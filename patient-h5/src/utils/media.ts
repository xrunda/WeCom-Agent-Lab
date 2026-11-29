/** 读取本地音视频时长（毫秒）；读不出来时 reject，由调用方提示重录 */
export function readMediaDuration(file: Blob, kind: 'audio' | 'video'): Promise<number> {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('当前环境不支持读取媒体'));
      return;
    }
    const url = URL.createObjectURL(file);
    const element = document.createElement(kind === 'video' ? 'video' : 'audio');
    const cleanup = (): void => {
      URL.revokeObjectURL(url);
      element.removeAttribute('src');
    };
    element.preload = 'metadata';
    element.onloadedmetadata = () => {
      const duration = element.duration;
      cleanup();
      if (!Number.isFinite(duration) || duration <= 0) {
        reject(new Error('无法读取时长，请重新录制'));
        return;
      }
      resolve(Math.round(duration * 1000));
    };
    element.onerror = () => {
      cleanup();
      reject(new Error('无法读取这段视频，请重新录制'));
    };
    element.src = url;
  });
}
