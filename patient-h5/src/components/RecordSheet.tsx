/**
 * 记录面板（H06 餐食 / H07 晚间回顾 / MM-02 多媒体）。
 *
 * 顺序与失败处理都按契约：先建文字记录，再传媒体；媒体失败只提示重试，
 * 已保存的记录不受影响。识别候选与患者确认分开，候选不清空。
 *
 * MM-02：入口可以直接带一张照片或一段视频进来；上传后等语音转写，
 * 转写结果预填到「吃了什么」，患者改两个字就能确认。补录也可以直接说一句。
 *
 * 静默补充通道：文字框常显、拍照/相册/录像/语音并列，少一步进入记录；
 * 文案默认「在服务群里发也一样」，不把 H5 当成主入口。
 *
 * 布局借紧凑一屏：已选媒体预览紧跟标题置顶（拍完就能看到），
 * 文字框与一行四个入口放在下面；保存后轮询服务端转码结果，转好即回放。
 */
import { useEffect, useRef, useState } from 'react';

import { Sheet } from './Sheet.tsx';

import {
  confirmRecordFoods,
  createEveningReview,
  createMealRecord,
  fetchRecordDetail,
  fetchRecordHistory,
  isDemoMode,
  newIdempotencyKey,
  uploadRecordMedia,
  uploadRecordPhoto,
  waitForTranscript,
  type FoodCandidate,
  type MealType,
} from '../api.ts';
import { isAudioRecordingSupported, startAudioRecording } from '../utils/recorder.ts';
import type { AudioRecording, RecordingHandle } from '../utils/recorder.ts';
import { photoPrepareErrorMessage, preparePhotoForUpload } from '../utils/image.ts';
import { localDateKey, summarizeDayMeals } from '../utils/dayMeals.ts';

const MEAL_LABELS: Record<MealType, string> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
  snack: '加餐',
};

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatContextTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const REVIEW_OPTIONS = {
  overall: [
    { key: 'good', label: '不错' },
    { key: 'fair', label: '一般' },
    { key: 'tired', label: '有点累' },
    { key: 'uncomfortable', label: '不太舒服' },
  ],
  mood: [
    { key: 'calm', label: '平静' },
    { key: 'happy', label: '愉快' },
    { key: 'low', label: '低落' },
    { key: 'anxious', label: '烦躁' },
  ],
  sleep: [
    { key: 'good', label: '睡得好' },
    { key: 'light', label: '睡得浅' },
    { key: 'poor', label: '没睡好' },
    { key: 'insomnia', label: '失眠' },
  ],
} as const;

export interface InitialMedia {
  kind: 'image' | 'video';
  file: File;
  /** 视频时长（毫秒），入口处已经校验过 ≤30 秒 */
  durationMs?: number;
}

export interface RecordContext {
  /** 正在记录的计划事项（来自日历），让患者知道这顿饭落到哪 */
  title: string;
  scheduledAt: number;
}

interface Props {
  mode: 'meal' | 'review';
  defaultMealType: MealType;
  linkedCalendarItemId?: string;
  /** 入口（快门卡）带进来的照片 / 视频 */
  initialMedia?: InitialMedia;
  /** 从日历事项进来时带上标题与时间，面板顶部明确显示 */
  context?: RecordContext;
  /** 今天还剩的下一餐（来自日历待办），保存后回执里补一句 */
  nextMeal?: { scheduledAt: number; title: string } | null;
  onClose: () => void;
  onSaved: (message: string, recordId?: string) => void;
}

export function RecordSheet({
  mode,
  defaultMealType,
  linkedCalendarItemId,
  initialMedia,
  context,
  nextMeal,
  onClose,
  onSaved,
}: Props) {
  const [mealType, setMealType] = useState<MealType>(defaultMealType);
  const [foodText, setFoodText] = useState('');
  const [notes, setNotes] = useState('');
  const [review, setReview] = useState<Record<string, string>>({});
  const [discomfort, setDiscomfort] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [photoState, setPhotoState] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<FoodCandidate[]>([]);
  const [recordId, setRecordId] = useState<string | null>(null);
  // MM-02：入口带来的媒体，保存记录之后上传
  const [pendingMedia, setPendingMedia] = useState<InitialMedia | null>(initialMedia ?? null);
  const [mediaState, setMediaState] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  /** 保存前先录好的语音，随记录一起上传 */
  const [stagedAudio, setStagedAudio] = useState<AudioRecording | null>(null);
  /** 保存完成后的可见反馈（避免「点了没反应」） */
  const [savedFlash, setSavedFlash] = useState<string | null>(null);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  /** 已保存的视频：等 media-worker 转出 H.264 / 首帧后换回可播放预览 */
  const [savedVideo, setSavedVideo] = useState<{
    mediaId: string;
    bytes: number;
    state: 'processing' | 'ready' | 'failed';
    hasPlayback: boolean;
    hasPoster: boolean;
  } | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  /** 录完语音选择「转成文字」：保存后把转写当正文 */
  const [preferTranscript, setPreferTranscript] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  /** 安卓 webview 解不了 HEVC：别把黑框当预览 */
  const [videoBroken, setVideoBroken] = useState(false);
  /** 视频元数据已加载（原生控件可播）；iOS 微信不点播放不加载元数据，不能拿它当失败 */
  const [videoLoadable, setVideoLoadable] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const idKey = useRef(newIdempotencyKey());
  const recordingRef = useRef<RecordingHandle | null>(null);
  const previewUrl = useRef<string | null>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);

  // 关闭面板时别让麦克风一直开着
  useEffect(
    () => () => {
      recordingRef.current?.cancel();
      recordingRef.current = null;
    },
    [],
  );

  // 录音计时：让「点一下就开始录」这件事看得见
  useEffect(() => {
    if (!recording) {
      setRecordingSeconds(0);
      return;
    }
    setRecordingSeconds(0);
    const timer = setInterval(() => setRecordingSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [recording]);

  // 选视频不再用定时器判死刑：iOS 微信不点播放不加载元数据，以前的 1.5s 定时器会把
  // 本来能播的视频误判成「无法预览」。只在真实 error / 点播放失败时才退回文件卡。
  useEffect(() => {
    setVideoBroken(false);
    setVideoLoadable(false);
    setVideoPlaying(false);
  }, [pendingMedia]);

  useEffect(() => {
    if (!stagedAudio) {
      setAudioUrl(null);
      return;
    }
    const url = URL.createObjectURL(stagedAudio.blob);
    setAudioUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [stagedAudio]);

  useEffect(() => {
    if (!pendingMedia) {
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = null;
      setPreviewSrc(null);
      return;
    }
    const url = URL.createObjectURL(pendingMedia.file);
    previewUrl.current = url;
    setPreviewSrc(url);
    return () => {
      URL.revokeObjectURL(url);
      if (previewUrl.current === url) previewUrl.current = null;
    };
  }, [pendingMedia]);

  // 选了照片/视频后把弹层拉回顶部，让刚拍的媒体预览露出来
  useEffect(() => {
    if (!pendingMedia) return;
    const dialog = previewRef.current?.closest('dialog');
    if (dialog && typeof dialog.scrollTo === 'function') {
      dialog.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      previewRef.current?.scrollIntoView?.({ block: 'start' });
    }
  }, [pendingMedia]);

  /** 点预览按钮才真正起播：用户手势触发，iOS 微信才会加载并出声；失败才退回文件卡 */
  const playSelectedVideo = async (): Promise<void> => {
    const video = videoRef.current;
    if (!video) return;
    try {
      await video.play();
      setVideoPlaying(true);
    } catch {
      setVideoBroken(true);
    }
  };

  /** 转写结果进来说了算：输入框还空就直接填，已经有字就留着让患者决定 */
  const applyTranscript = (text: string): void => {
    const clean = text.trim();
    if (clean === '') return;
    setTranscript(clean);
    setFoodText((current) => (current.trim() === '' ? clean : current));
  };

  /** 保存回执：从今天的统一记录里数第几餐（含群里/单聊已入账的餐） */
  const refreshReceipt = async (): Promise<void> => {
    try {
      const history = await fetchRecordHistory(localDateKey());
      const summary = summarizeDayMeals(history.items, history.archiveMeals);
      const types = summary.mealTypesLabel ? `（${summary.mealTypesLabel}）` : '';
      setSavedFlash(summary.count > 0 ? `已记下 · 今天第 ${summary.count} 餐${types}` : '已记下');
    } catch {
      setSavedFlash('已记下');
    }
  };

  const save = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      if (mode === 'meal') {
        const hasText = foodText.trim() !== '';
        if (!recordId && !hasText && !pendingMedia && !stagedAudio) {
          setError('先拍一张、从相册选一张、说一句，或者写几个字');
          return;
        }
        const foods = foodText
          .split(/[、,，\s]+/)
          .filter(Boolean)
          .map((name) => ({ name }));
        // 已经保存过：按钮变成「更新这一餐」，只更新文字，不再新建记录
        if (recordId) {
          await confirmRecordFoods(recordId, foods);
          setSavedFlash('文字已更新');
          onSaved('已更新这一餐', recordId ?? undefined);
          return;
        }
        const record = await createMealRecord({
          occurredAt: Date.now(),
          mealType,
          confirmedFoods: foods,
          ...(notes ? { patientNotes: notes } : {}),
          ...(linkedCalendarItemId ? { linkedCalendarItemId } : {}),
          idempotencyKey: idKey.current,
        });
        setRecordId(record.id);
        setSavedFlash('已记下');
        void refreshReceipt();
        onSaved('已记录这一餐', record.id);
        // 媒体与转写在后台继续，不阻塞按钮：否则会「正在保存…」卡一分钟
        if (pendingMedia) {
          const media = pendingMedia;
          setPendingMedia(null);
          void uploadSelectedMedia(record.id, media);
        }
        if (stagedAudio) {
          const audio = stagedAudio;
          setStagedAudio(null);
          void uploadAudio(record.id, audio);
        }
      } else {
        await createEveningReview({
          occurredAt: Date.now(),
          ...(review.overall ? { overall: review.overall } : {}),
          ...(review.mood ? { mood: review.mood } : {}),
          ...(review.sleep ? { sleep: review.sleep } : {}),
          ...(discomfort ? { discomfort } : {}),
          ...(notes ? { notes } : {}),
          idempotencyKey: idKey.current,
        });
        onSaved('已记录今天的感受');
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const uploadSelectedMedia = async (id: string, media: InitialMedia): Promise<void> => {
    setMediaState('正在上传…');
    try {
      if (media.kind === 'image') {
        const result = await uploadRecordPhoto({ recordId: id, file: media.file });
        setCandidates(result.recognition.candidates);
        setMediaState(
          result.recognition.status === 'skipped' || result.recognition.status === 'failed'
            ? '照片已保存；暂时识别不出菜品，可以自己填写'
            : `识别到 ${result.recognition.candidates.length} 个候选，请确认`,
        );
        return;
      }
      const uploaded = await uploadRecordMedia({
        recordId: id,
        kind: 'video',
        blob: media.file,
        contentType: media.file.type || 'video/mp4',
        ...(media.durationMs === undefined ? {} : { durationMs: media.durationMs }),
      });
      setMediaState('视频已保存，正在听你说的话…');
      if (uploaded.mediaId) {
        setSavedVideo({
          mediaId: uploaded.mediaId,
          bytes: media.file.size,
          state: 'processing',
          hasPlayback: false,
          hasPoster: false,
        });
        void pollVideoReady(id, uploaded.mediaId);
      }
      void followTranscript(id);
    } catch (err) {
      // 媒体失败不影响已保存的记录
      setMediaState(err instanceof Error ? `上传失败：${err.message}` : '上传失败，可重试');
    }
  };

  /**
   * 服务端对保存后的视频做 H.264 转码与首帧封面（media-worker），
   * 这里轮询已有的记录详情接口，转好就换成可回放预览；失败不打断转写提示。
   */
  const pollVideoReady = async (id: string, mediaId: string): Promise<void> => {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      try {
        const detail = await fetchRecordDetail(id);
        const media = detail.media?.find((item) => item.id === mediaId);
        if (media) {
          const hasPlayback = Boolean(media.playbackKey);
          const hasPoster = Boolean(media.posterKey);
          if (hasPlayback || hasPoster || media.status === 'done') {
            setSavedVideo((current) =>
              current && current.mediaId === mediaId
                ? { ...current, state: 'ready', hasPlayback, hasPoster }
                : current,
            );
            return;
          }
          if (media.status === 'failed') {
            setSavedVideo((current) =>
              current && current.mediaId === mediaId ? { ...current, state: 'failed' } : current,
            );
            return;
          }
        }
      } catch {
        // 轮询失败不打断流程，下一轮再看
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    setSavedVideo((current) =>
      current && current.mediaId === mediaId ? { ...current, state: 'failed' } : current,
    );
  };

  const followTranscript = async (id: string): Promise<void> => {
    const result = await waitForTranscript(id);
    if (!result) {
      setMediaState('已保存；转写还在排队，稍后回记录里能看到');
      return;
    }
    if (result.status === 'failed') {
      setMediaState(
        result.errorCode === 'MEDIA_TOO_LONG'
          ? '这段超过 30 秒，请重录一段短的'
          : result.errorCode === 'EXTRACT_EMPTY'
            ? '这段里没有声音，可以补一句或改用文字'
            : '这段没听清，可以再补一句，或者自己填写',
      );
      return;
    }
    if (result.transcript) {
      applyTranscript(result.transcript);
      setMediaState('听清了，已填进「吃了什么」，不对可以改');
    }
  };

  const uploadPhoto = async (file: File): Promise<void> => {
    if (!recordId) {
      setPhotoState('请先保存文字记录，再上传照片');
      return;
    }
    setPhotoState('正在上传…');
    try {
      const result = await uploadRecordPhoto({ recordId, file });
      setCandidates(result.recognition.candidates);
      setPhotoState(
        result.recognition.status === 'skipped' || result.recognition.status === 'failed'
          ? '照片已保存；暂时识别不出菜品，可以自己填写'
          : `识别到 ${result.recognition.candidates.length} 个候选，请确认`,
      );
      if (result.recognition.candidates.length > 0) {
        await confirmRecordFoods(
          recordId,
          result.recognition.candidates.map((item) => ({ name: item.name })),
        );
      }
    } catch (err) {
      // 照片失败不影响已保存的记录
      setPhotoState(err instanceof Error ? `上传失败：${err.message}` : '上传失败，可重试');
    }
  };

  const uploadAudio = async (id: string, audio: AudioRecording): Promise<void> => {
    setMediaState('正在上传语音…');
    await uploadRecordMedia({
      recordId: id,
      kind: 'audio',
      blob: audio.blob,
      contentType: audio.contentType,
      durationMs: audio.durationMs,
    });
    setMediaState('语音已保存，正在听你说的话…');
    void followTranscript(id);
  };

  /** 相册照片：大图或 HEIC 先本地压成 JPEG 再进待上传/上传；压不动给可行动提示，不阻塞文字记录 */
  const acceptPhoto = async (file: File): Promise<void> => {
    setMediaState('正在处理照片…');
    let prepared: File;
    try {
      prepared = await preparePhotoForUpload(file);
    } catch (err) {
      setMediaState(photoPrepareErrorMessage(err));
      return;
    }
    setMediaState(null);
    if (recordId) await uploadPhoto(prepared);
    else setPendingMedia({ kind: 'image', file: prepared });
  };

  /** 记录还没保存就先暂存；已经保存了就直接上传 */
  const pickMedia = async (file: File, kind: 'image' | 'video'): Promise<void> => {
    if (kind === 'image') {
      if (recordId) await uploadPhoto(file);
      else setPendingMedia({ kind: 'image', file });
      return;
    }
    // 不在这里读时长：安卓 webview 解不了 HEVC 元数据会卡死，时长交给服务端从音轨判断
    if (recordId) await uploadSelectedMedia(recordId, { kind: 'video', file });
    else setPendingMedia({ kind: 'video', file });
  };

  const toggleRecording = async (): Promise<void> => {
    if (recording) {
      const handle = recordingRef.current;
      recordingRef.current = null;
      setRecording(false);
      if (!handle) return;
      try {
        const audio = await handle.stop();
        if (!recordId) {
          setStagedAudio(audio);
          setMediaState(`已录好 ${Math.round(audio.durationMs / 1000)} 秒，保存后一起上传`);
          return;
        }
        await uploadAudio(recordId, audio);
      } catch (err) {
        setMediaState(err instanceof Error ? `语音保存失败：${err.message}` : '语音保存失败，可重试');
      }
      return;
    }
    try {
      recordingRef.current = await startAudioRecording();
      setRecording(true);
      setMediaState('录音中，最长 30 秒；再点一次结束');
    } catch (err) {
      setMediaState(err instanceof Error ? err.message : '录音失败，可以改用文字补录');
    }
  };

  const demo = isDemoMode();
  const canRecord = !demo && isAudioRecordingSupported();

  return (
    <Sheet open onClose={onClose} label={mode === 'meal' ? '记录这一餐' : '晚间回顾'}>
      <div className="sheet__head">
        <h2>{mode === 'meal' ? '记录这一餐' : '晚间回顾'}</h2>
        <button type="button" className="sheet__close" aria-label="关闭" onClick={onClose}>
          ✕
        </button>
      </div>
      {mode === 'meal' && context && (
        <p className="record-context">
          {formatContextTime(context.scheduledAt)} · {context.title}
          <span className="record-context__hint">这顿记录会落到这一项上</span>
        </p>
      )}

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      {mode === 'meal' ? (
        <>
          {pendingMedia && (
            <div className="record-preview" ref={previewRef}>
              {pendingMedia.kind === 'image' ? (
                <img className="record-preview__media" src={previewSrc ?? undefined} alt="已选好的照片" />
              ) : videoBroken ? (
                <div className="record-preview__video-fallback">
                  <span className="record-preview__emoji" aria-hidden="true">🎬</span>
                  <div className="record-preview__fallback-text">
                    <strong>视频已选好（{formatBytes(pendingMedia.file.size)}）</strong>
                    <span className="muted">
                      这台设备无法预览这种视频格式；保存后会自动转成文字，也会转成可播放的通用格式。
                    </span>
                  </div>
                </div>
              ) : (
                <div className="record-preview__stage">
                  <video
                    ref={videoRef}
                    className="record-preview__media"
                    src={previewSrc ?? undefined}
                    controls
                    playsInline
                    preload="metadata"
                    onLoadedMetadata={() => setVideoLoadable(true)}
                    onPlaying={() => setVideoPlaying(true)}
                    onError={() => setVideoBroken(true)}
                  />
                  {!videoLoadable && !videoPlaying && (
                    <button
                      type="button"
                      className="record-preview__play"
                      onClick={() => void playSelectedVideo()}
                    >
                      ▶ 点这里预览视频
                    </button>
                  )}
                </div>
              )}
              <div className="record-preview__meta">
                <span>
                  {pendingMedia.kind === 'image'
                    ? `已选好这张照片（${formatBytes(pendingMedia.file.size)}）`
                    : `已选好这段视频（${formatBytes(pendingMedia.file.size)}）`}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-inline"
                  onClick={() => {
                    setPendingMedia(null);
                    setMediaState(null);
                  }}
                >
                  删除重选
                </button>
              </div>
            </div>
          )}
          {!pendingMedia && savedVideo && (
            <div className="record-preview record-preview--saved">
              {savedVideo.state === 'ready' ? (
                <>
                  <video
                    className="record-preview__media"
                    controls
                    playsInline
                    muted
                    preload="metadata"
                    src={
                      savedVideo.hasPlayback
                        ? `/zhiban/h5/media/${savedVideo.mediaId}?playback=1`
                        : `/zhiban/h5/media/${savedVideo.mediaId}`
                    }
                    poster={
                      savedVideo.hasPoster
                        ? `/zhiban/h5/media/${savedVideo.mediaId}?poster=1`
                        : undefined
                    }
                  />
                  <div className="record-preview__meta">
                    <span>视频已转好，可以回放</span>
                  </div>
                </>
              ) : savedVideo.state === 'processing' ? (
                <div className="record-preview__video-fallback">
                  <span className="record-preview__emoji" aria-hidden="true">🎬</span>
                  <div className="record-preview__fallback-text">
                    <strong>视频已保存（{formatBytes(savedVideo.bytes)}）</strong>
                    <span className="muted">正在把视频转成通用格式，稍等几秒…</span>
                  </div>
                </div>
              ) : (
                <div className="record-preview__video-fallback">
                  <span className="record-preview__emoji" aria-hidden="true">🎬</span>
                  <div className="record-preview__fallback-text">
                    <strong>视频已保存（{formatBytes(savedVideo.bytes)}）</strong>
                    <span className="muted">
                      暂时没能生成可播放版本，稍后回记录里还能看到原视频与转写。
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
          {stagedAudio && (
            <div className="audio-card record-preview">
              <audio controls src={audioUrl ?? undefined} />
              <div className="audio-card__meta">
                <span>已录好 {Math.round(stagedAudio.durationMs / 1000)} 秒</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-inline"
                  onClick={() => {
                    setStagedAudio(null);
                    setPreferTranscript(false);
                    setMediaState(null);
                  }}
                >
                  删除重录
                </button>
              </div>
              <button
                type="button"
                className={`btn btn-inline ${preferTranscript ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setPreferTranscript((value) => !value)}
              >
                {preferTranscript ? '保存后转成文字 ✓' : '转成文字'}
              </button>
              {preferTranscript && (
                <p className="audio-card__note">保存后会显示成文字，语音也会作为记录留存。</p>
              )}
            </div>
          )}

          <div className="sheet__row meal-type-row">
            {(Object.keys(MEAL_LABELS) as MealType[]).map((key) => (
              <button
                key={key}
                type="button"
                className={`btn btn-inline ${mealType === key ? 'btn-primary' : 'btn-secondary'}`}
                aria-pressed={mealType === key}
                onClick={() => setMealType(key)}
              >
                {MEAL_LABELS[key]}
              </button>
            ))}
          </div>
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            data-testid="meal-photo-input"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              if (file) void pickMedia(file, 'image');
            }}
          />
          <input
            ref={galleryInputRef}
            type="file"
            accept="image/*"
            data-testid="meal-gallery-input"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              if (file) void acceptPhoto(file);
            }}
          />
          <input
            ref={videoInputRef}
            type="file"
            accept="video/*"
            capture="environment"
            data-testid="meal-video-input"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              if (file) void pickMedia(file, 'video');
            }}
          />

          <div className="field">
            <label htmlFor="foods">今天吃了什么</label>
            <textarea
              id="foods"
              rows={2}
              value={foodText}
              onChange={(event) => setFoodText(event.target.value)}
              placeholder="比如：清蒸鲈鱼、米饭和清炒菠菜"
            />
          </div>
          <p className="record-channel-hint">
            在服务群里发照片、语音或文字也会记下；不想在群里说，也可以在这里悄悄记。
          </p>

          <div className="capture-card">
            {!pendingMedia && !savedVideo && (
              <p className="capture-card__hint">选一个就行：拍张照、从相册选一张，或者直接说一句。</p>
            )}
            <div className="capture-grid">
              <button type="button" className="capture-tile" onClick={() => photoInputRef.current?.click()}>
                <span className="capture-tile__emoji" aria-hidden="true">📷</span>
                <span>拍照</span>
              </button>
              <button type="button" className="capture-tile" onClick={() => galleryInputRef.current?.click()}>
                <span className="capture-tile__emoji" aria-hidden="true">🖼️</span>
                <span>相册选图</span>
              </button>
              <button type="button" className="capture-tile" onClick={() => videoInputRef.current?.click()}>
                <span className="capture-tile__emoji" aria-hidden="true">🎬</span>
                <span>录像</span>
              </button>
              {canRecord && (
                <button
                  type="button"
                  className={`capture-tile${recording ? ' is-recording' : ''}`}
                  onClick={() => void toggleRecording()}
                >
                  <span className="capture-tile__emoji" aria-hidden="true">{recording ? '⏹' : '🎙'}</span>
                  <span>{recording ? `${recordingSeconds}s 结束` : '说一句'}</span>
                </button>
              )}
            </div>
          </div>

          <details className="record-more">
            <summary>加一句感受（可选）</summary>
            <div className="field">
              <label htmlFor="meal-notes">感受（可选）</label>
              <input
                id="meal-notes"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="吃得怎么样"
              />
            </div>
          </details>
          {transcript && transcript !== foodText && (
            <div className="sheet__transcript">
              <p className="muted">你说的：{transcript}</p>
              <button type="button" className="btn btn-secondary btn-inline" onClick={() => setFoodText(transcript)}>
                用这段文字
              </button>
            </div>
          )}
          {mediaState && (
            <p className="capture-status" role="status">
              {mediaState}
            </p>
          )}
          {recordId && (
            <div className="sheet__photo">
              <div className="sheet__row">
                <button type="button" className="btn btn-secondary btn-inline" onClick={() => photoInputRef.current?.click()}>
                  再拍一张（可选）
                </button>
                <button type="button" className="btn btn-secondary btn-inline" onClick={() => galleryInputRef.current?.click()}>
                  从相册选
                </button>
                <button type="button" className="btn btn-secondary btn-inline" onClick={() => videoInputRef.current?.click()}>
                  再录一段
                </button>
                {canRecord && (
                  <button
                    type="button"
                    className={`btn btn-inline ${recording ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => void toggleRecording()}
                  >
                    {recording ? `录音中 ${recordingSeconds}s · 点我结束` : '补录语音'}
                  </button>
                )}
              </div>
              {photoState && <p className="muted">{photoState}</p>}
              {candidates.length > 0 && (
                <ul className="sheet__candidates">
                  {candidates.map((item) => (
                    <li key={item.name}>{item.name}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          {(['overall', 'mood', 'sleep'] as const).map((group) => (
            <div key={group} className="sheet__group">
              <p className="muted">
                {group === 'overall' ? '整体感受' : group === 'mood' ? '心情' : '昨晚睡眠'}
              </p>
              <div className="sheet__row">
                {REVIEW_OPTIONS[group].map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    className={`btn btn-inline ${review[group] === option.key ? 'btn-primary' : 'btn-secondary'}`}
                    aria-pressed={review[group] === option.key}
                    onClick={() =>
                      setReview((prev) => ({
                        ...prev,
                        [group]: prev[group] === option.key ? '' : option.key,
                      }))
                    }
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <div className="field">
            <label htmlFor="discomfort">有没有不舒服（可不填）</label>
            <input
              id="discomfort"
              value={discomfort}
              onChange={(event) => setDiscomfort(event.target.value)}
              placeholder="例如：晚饭后有点胀"
            />
          </div>
          <p className="muted">每一项都可以跳过；没填不代表没有异常。</p>
        </>
      )}

      <div className="sheet__actions">
        {savedFlash && (
          <p className="save-flash" role="status">
            {savedFlash}
          </p>
        )}
        {mode === 'meal' && savedFlash?.startsWith('已记下') && nextMeal && (
          <p className="save-flash save-flash--next">
            下一餐 {formatContextTime(nextMeal.scheduledAt)} {nextMeal.title}
          </p>
        )}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
          {busy ? '正在保存…' : recordId ? '更新这一餐' : '保存'}
        </button>
      </div>
    </Sheet>
  );
}
