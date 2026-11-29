/**
 * 语音补录（MM-02）：浏览器内录音，最长 30 秒。
 *
 * 只用 getUserMedia + MediaRecorder；iOS Safari 输出 audio/mp4，安卓 Chrome 输出
 * audio/webm。企微内置浏览器若不支持，调用方根据 `isAudioRecordingSupported()` 隐藏入口。
 */
export interface AudioRecording {
  blob: Blob;
  durationMs: number;
  contentType: string;
}

export interface RecordingHandle {
  stop(): Promise<AudioRecording>;
  cancel(): void;
}

const MAX_MS = 30_000;

export function isAudioRecordingSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

export async function startAudioRecording(maxMs = MAX_MS): Promise<RecordingHandle> {
  if (!isAudioRecordingSupported()) {
    throw new Error('当前浏览器不支持录音，可以直接输入文字');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  // 与后端 allowlist 对齐：只报 audio/webm 或 audio/mp4，不带 codecs 参数
  const contentType = MediaRecorder.isTypeSupported?.('audio/webm')
    ? 'audio/webm'
    : MediaRecorder.isTypeSupported?.('audio/mp4')
      ? 'audio/mp4'
      : 'audio/webm';
  const recorder = new MediaRecorder(stream, { mimeType: contentType });
  const chunks: Blob[] = [];
  const startedAt = Date.now();
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  };

  const stopped = new Promise<AudioRecording>((resolve, reject) => {
    recorder.onstop = () => {
      stream.getTracks().forEach((track) => track.stop());
      resolve({
        blob: new Blob(chunks, { type: contentType }),
        durationMs: Math.min(Date.now() - startedAt, maxMs),
        contentType,
      });
    };
    recorder.onerror = () => {
      stream.getTracks().forEach((track) => track.stop());
      reject(new Error('录音失败，可以改用文字补录'));
    };
  });

  const timer = setTimeout(() => {
    if (recorder.state !== 'inactive') recorder.stop();
  }, maxMs);
  timer.unref?.();
  recorder.start();

  return {
    async stop() {
      clearTimeout(timer);
      if (recorder.state !== 'inactive') recorder.stop();
      return stopped;
    },
    cancel() {
      clearTimeout(timer);
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // 已经停了就忽略
      }
      stream.getTracks().forEach((track) => track.stop());
    },
  };
}
