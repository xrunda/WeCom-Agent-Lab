/**
 * 记录面板（H06 餐食 / H07 晚间回顾 / MM-02 多媒体）。
 *
 * 顺序与失败处理都按契约：先建文字记录，再传媒体；媒体失败只提示重试，
 * 已保存的记录不受影响。识别候选与患者确认分开，候选不清空。
 *
 * MM-02：入口可以直接带一张照片或一段视频进来；上传后等语音转写，
 * 转写结果预填到「吃了什么」，患者改两个字就能确认。补录也可以直接说一句。
 */
import { useEffect, useRef, useState } from 'react';

import { Sheet } from './Sheet.tsx';

import {
  confirmRecordFoods,
  createEveningReview,
  createMealRecord,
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
import { readMediaDuration } from '../utils/media.ts';

const MEAL_LABELS: Record<MealType, string> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
  snack: '加餐',
};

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

interface Props {
  mode: 'meal' | 'review';
  defaultMealType: MealType;
  linkedCalendarItemId?: string;
  /** 入口（快门卡）带进来的照片 / 视频 */
  initialMedia?: InitialMedia;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function RecordSheet({
  mode,
  defaultMealType,
  linkedCalendarItemId,
  initialMedia,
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
  const photoInputRef = useRef<HTMLInputElement | null>(null);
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

  /** 转写结果进来说了算：输入框还空就直接填，已经有字就留着让患者决定 */
  const applyTranscript = (text: string): void => {
    const clean = text.trim();
    if (clean === '') return;
    setTranscript(clean);
    setFoodText((current) => (current.trim() === '' ? clean : current));
  };

  const save = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      if (mode === 'meal') {
        const foods = foodText
          .split(/[、,，\s]+/)
          .filter(Boolean)
          .map((name) => ({ name }));
        const record = await createMealRecord({
          occurredAt: Date.now(),
          mealType,
          confirmedFoods: foods,
          ...(notes ? { patientNotes: notes } : {}),
          ...(linkedCalendarItemId ? { linkedCalendarItemId } : {}),
          idempotencyKey: idKey.current,
        });
        setRecordId(record.id);
        onSaved('已记录这一餐');
        if (pendingMedia) {
          await uploadSelectedMedia(record.id, pendingMedia);
          setPendingMedia(null);
        }
        if (stagedAudio) {
          const audio = stagedAudio;
          setStagedAudio(null);
          await uploadAudio(record.id, audio);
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
      const durationMs = media.durationMs ?? 0;
      await uploadRecordMedia({
        recordId: id,
        kind: 'video',
        blob: media.file,
        contentType: media.file.type || 'video/mp4',
        durationMs,
      });
      setMediaState('视频已保存，正在听你说的话…');
      await followTranscript(id);
    } catch (err) {
      // 媒体失败不影响已保存的记录
      setMediaState(err instanceof Error ? `上传失败：${err.message}` : '上传失败，可重试');
    }
  };

  const followTranscript = async (id: string): Promise<void> => {
    const result = await waitForTranscript(id);
    if (!result) {
      setMediaState('已保存；转写还在排队，稍后回记录里能看到');
      return;
    }
    if (result.status === 'failed') {
      setMediaState('这段没听清，可以再补一句，或者自己填写');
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
    await followTranscript(id);
  };

  /** 记录还没保存就先暂存；已经保存了就直接上传 */
  const pickMedia = async (file: File, kind: 'image' | 'video'): Promise<void> => {
    if (kind === 'image') {
      if (recordId) await uploadPhoto(file);
      else setPendingMedia({ kind: 'image', file });
      return;
    }
    try {
      const durationMs = await readMediaDuration(file, 'video');
      if (durationMs > 30_000) {
        setMediaState('视频最长 30 秒，请重录或改用拍照');
        return;
      }
      if (recordId) await uploadSelectedMedia(recordId, { kind: 'video', file, durationMs });
      else setPendingMedia({ kind: 'video', file, durationMs });
    } catch (err) {
      setMediaState(err instanceof Error ? err.message : '无法读取这段视频');
    }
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
      <h2>{mode === 'meal' ? '记录这一餐' : '晚间回顾'}</h2>

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      {mode === 'meal' ? (
        <>
          {pendingMedia && (
            <div className="sheet__preview">
              {pendingMedia.kind === 'image' ? (
                <img src={previewSrc ?? undefined} alt="这一餐的照片" />
              ) : (
                <video src={previewSrc ?? undefined} controls playsInline muted />
              )}
              <button
                type="button"
                className="btn btn-ghost btn-inline"
                onClick={() => {
                  setPendingMedia(null);
                  setMediaState(null);
                }}
              >
                删除这张{ pendingMedia.kind === 'image' ? '照片' : '视频' }
              </button>
            </div>
          )}
          <div className="sheet__row">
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
          <div className="field">
            <label htmlFor="foods">吃了什么（用顿号分隔）</label>
            <input
              id="foods"
              value={foodText}
              onChange={(event) => setFoodText(event.target.value)}
              placeholder="例如：米饭、清蒸鱼、西兰花"
            />
          </div>
          {transcript && transcript !== foodText && (
            <div className="sheet__transcript">
              <p className="muted">你说的：{transcript}</p>
              <button type="button" className="btn btn-secondary btn-inline" onClick={() => setFoodText(transcript)}>
                用这段文字
              </button>
            </div>
          )}
          <div className="field">
            <label htmlFor="meal-notes">感受（可选）</label>
            <input
              id="meal-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="吃得怎么样"
            />
          </div>
          {/* 保存前后共用的拍摄入口：入口没带媒体时，面板里也能直接拍/录 */}
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              if (file) void pickMedia(file, 'image');
            }}
          />
          <input
            ref={videoInputRef}
            type="file"
            accept="video/*"
            capture="environment"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              if (file) void pickMedia(file, 'video');
            }}
          />
          {!recordId && (
            <div className="sheet__capture">
              <p className="muted">想说得清楚一点，可以拍一张、录一段，或者先说一句（都可以跳过）</p>
              <div className="sheet__row">
                <button type="button" className="btn btn-secondary btn-inline" onClick={() => photoInputRef.current?.click()}>
                  拍照
                </button>
                <button type="button" className="btn btn-secondary btn-inline" onClick={() => videoInputRef.current?.click()}>
                  录像
                </button>
                {canRecord && (
                  <button
                    type="button"
                    className={`btn btn-inline ${recording ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => void toggleRecording()}
                  >
                    {recording ? '结束录音' : '说一句（可选）'}
                  </button>
                )}
              </div>
              {stagedAudio && (
                <p className="muted">
                  已录好 {Math.round(stagedAudio.durationMs / 1000)} 秒语音，保存后一起上传
                </p>
              )}
            </div>
          )}
          {mediaState && <p className="muted">{mediaState}</p>}
          {recordId && (
            <div className="sheet__photo">
              <div className="sheet__row">
                <button type="button" className="btn btn-secondary btn-inline" onClick={() => photoInputRef.current?.click()}>
                  再拍一张（可选）
                </button>
                <button type="button" className="btn btn-secondary btn-inline" onClick={() => videoInputRef.current?.click()}>
                  再录一段（可选）
                </button>
                {canRecord && (
                  <button
                    type="button"
                    className={`btn btn-inline ${recording ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => void toggleRecording()}
                  >
                    {recording ? '结束录音' : '说一句补录'}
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
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
          {busy ? '正在保存…' : '保存'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          关闭
        </button>
      </div>
    </Sheet>
  );
}
