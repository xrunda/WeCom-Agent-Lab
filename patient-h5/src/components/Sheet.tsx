/**
 * 底部弹层：原生 <dialog> 包装。
 *
 * 用原生模态而不是自建遮罩，浏览器直接提供：页面 inert、焦点陷阱与归还、
 * top layer、::backdrop、Esc 与移动端返回手势关闭。
 * 点击外部关闭用 `closedby="any"`（Safari 缺失时降级为只支持 Esc，指南认可）。
 *
 * 动效：从屏幕外弹簧上滑；顶部抓手可下拉，松手按距离/速度决定弹回还是关闭。
 * 拖拽关闭、遮罩关闭、Esc 都先播完下滑动画再交还父组件；
 * 弹层内部按钮触发的关闭由父组件直接卸载，没有离场动画（组件拿不到那次调用）。
 *
 * jsdom 没有 showModal，测试环境退化为设置 open 属性。
 */
import { useCallback, useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';

/** 下滑离场时长，与 styles.css 里 .sheet.is-closing 的 transition 保持一致 */
const EXIT_MS = 280;
/** 向下拖过弹层高度的这个比例就关闭；矮弹层用最小像素兜底 */
const CLOSE_RATIO = 0.22;
const CLOSE_MIN_PX = 90;
/** 向下甩的速度阈值（px/ms），快速轻扫也能关 */
const CLOSE_VELOCITY = 0.55;

export function Sheet({
  open,
  onClose,
  label,
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** 无障碍名称（对应标题） */
  label: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  /** 离场动画进行中，避免重复触发 */
  const closingRef = useRef(false);
  /** 已经通知过父组件，防止 close 事件与超时各回调一次 */
  const notifiedRef = useRef(false);
  const dragRef = useRef({
    active: false,
    startY: 0,
    moved: 0,
    velocity: 0,
    lastY: 0,
    lastT: 0,
  });

  const notifyClosed = useCallback(() => {
    if (notifiedRef.current) return;
    notifiedRef.current = true;
    onCloseRef.current();
  }, []);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      notifiedRef.current = false;
      closingRef.current = false;
      dialog.classList.remove('is-closing', 'is-dragging');
      dialog.style.removeProperty('transform');
      dialog.style.removeProperty('--sheet-drag');
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      // 先让 translateY(100%) 落一次样式，再加 is-open，过渡才会从屏幕外开始
      void dialog.offsetHeight;
      dialog.classList.add('is-open');
    } else if (!open && dialog.open) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
  }, [open]);

  /** 播完下滑动画再关闭：拖拽、遮罩、Esc 共用 */
  const requestClose = useCallback(() => {
    const dialog = ref.current;
    if (!dialog || closingRef.current) return;
    closingRef.current = true;
    dialog.classList.remove('is-open', 'is-dragging');
    dialog.style.removeProperty('transform');
    dialog.style.removeProperty('--sheet-drag');
    dialog.classList.add('is-closing');
    window.setTimeout(() => {
      if (!ref.current) {
        notifyClosed();
        return;
      }
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      else if (dialog.open) dialog.removeAttribute('open');
      notifyClosed();
    }, EXIT_MS);
  }, [notifyClosed]);

  const onGrabberPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const dialog = ref.current;
    if (!dialog || closingRef.current) return;
    event.preventDefault();
    dragRef.current = {
      active: true,
      startY: event.clientY,
      moved: 0,
      velocity: 0,
      lastY: event.clientY,
      lastT: event.timeStamp,
    };
    dialog.classList.add('is-dragging');
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onGrabberPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const state = dragRef.current;
    const dialog = ref.current;
    if (!state.active || !dialog) return;
    // 只跟手向下：往上拖不把弹层提离底部
    const moved = Math.max(0, event.clientY - state.startY);
    const dt = event.timeStamp - state.lastT;
    if (dt > 0) state.velocity = (event.clientY - state.lastY) / dt;
    state.lastY = event.clientY;
    state.lastT = event.timeStamp;
    state.moved = moved;
    dialog.style.transform = `translateY(${moved}px)`;
    // 遮罩跟着变淡：拖得越远，背后页面越清楚
    dialog.style.setProperty('--sheet-drag', String(Math.min(moved / 260, 1)));
  };

  const endDrag = (): void => {
    const state = dragRef.current;
    const dialog = ref.current;
    if (!state.active) return;
    state.active = false;
    if (!dialog) return;
    dialog.classList.remove('is-dragging');
    const shouldClose =
      state.moved > Math.max(CLOSE_MIN_PX, dialog.offsetHeight * CLOSE_RATIO) ||
      (state.velocity > CLOSE_VELOCITY && state.moved > 24);
    // 清掉行内位移，交给 CSS：要么弹回原位，要么由 is-closing 滑出
    dialog.style.removeProperty('transform');
    dialog.style.removeProperty('--sheet-drag');
    if (shouldClose) requestClose();
  };

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      className="sheet"
      aria-label={label}
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={(event) => {
        // Esc / 遮罩：先播下滑动画，别让原生 close 立刻把弹层抽走
        event.preventDefault();
        requestClose();
      }}
      onClose={notifyClosed}
    >
      <div
        className="sheet__grabber"
        aria-hidden="true"
        onPointerDown={onGrabberPointerDown}
        onPointerMove={onGrabberPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      />
      {children}
    </dialog>
  );
}
