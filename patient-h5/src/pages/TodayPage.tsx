/**
 * 今天首页（H03，契约 api §6.1）。
 *
 * 区块顺序按概念图：日期 → 问候 → 陪伴与今日食养 → 下一件小事 →
 * 今天的节奏 → 快捷记录 → 相关食养 → 你的团队。
 *
 * 数据来自 /today；无计划时退回状态提示（PRD H03「无计划显示准备中」）。
 */
import { useEffect, useRef, useState } from 'react';

import { ApiError, fetchMe, fetchProfile, fetchRecordHistory, fetchToday } from '../api.ts';
import type { CalendarItemView, TodayView } from '../api.ts';
import { AssetSlot } from '../components/AssetSlot.tsx';
import { Icon } from '../components/Icon.tsx';
import { ASSETS } from '../assets.ts';
import { RecordSheet } from '../components/RecordSheet.tsx';
import type { InitialMedia } from '../components/RecordSheet.tsx';
import { mealTypeForTime } from '../utils/meals.ts';
import { localDateKey, summarizeDayMeals } from '../utils/dayMeals.ts';
import type { DayMealsSummary } from '../utils/dayMeals.ts';
import { agentBrief, agentMemories } from '../utils/agent.ts';
import type { AgentMemory } from '../utils/agent.ts';

const STATUS_TEXT: Record<string, string> = {
  done: '已完成',
  pending: '待进行',
  missed: '没做到',
  needs_help: '需要帮助',
  cancelled: '已取消',
};

function formatTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

interface Props {
  /** 无计划/准备中等状态的提示（来自 /me） */
  statusHint: { title: string; text: string } | null;
  /** 未完成建档时的主行动 */
  needOnboarding: boolean;
  onStartOnboarding: () => void;
  onOpenCalendar: () => void;
  onOpenNurture: () => void;
  onOpenTeam: () => void;
  onUnauthorized: () => void;
}

export function TodayPage({
  statusHint,
  needOnboarding,
  onStartOnboarding,
  onOpenCalendar,
  onOpenNurture,
  onOpenTeam,
  onUnauthorized,
}: Props) {
  const [today, setToday] = useState<TodayView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'meal' | 'review' | null>(null);
  /** 快门卡带进记录面板的照片 / 视频 */
  const [captured, setCaptured] = useState<InitialMedia | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [patientName, setPatientName] = useState<string | null>(null);
  /** /today 未返回陪伴天数时（真实接口 PH5-10 前为 null），用 /me 的值兜底 */
  const [fallbackCompanionDays, setFallbackCompanionDays] = useState<number | null>(null);
  const [agentName, setAgentName] = useState('知伴');
  const [memories, setMemories] = useState<AgentMemory[]>([]);
  /** 今日饮食：H5 这里的记录 + 群里/单聊存档的餐，合成一份 */
  const [dayMeals, setDayMeals] = useState<DayMealsSummary>({
    meals: [],
    count: 0,
    mealTypes: [],
    mealTypesLabel: '',
  });
  const [dayMealsLoading, setDayMealsLoading] = useState(true);

  const dayMealsDate = today?.date ?? localDateKey();
  /** 两条通道同一份数据；先由 /records/history 客户端合并，不改后端契约 */
  const reloadDayMeals = (date: string): Promise<void> =>
    fetchRecordHistory(date)
      .then((history) => setDayMeals(summarizeDayMeals(history.items, history.archiveMeals)))
      .catch(() => undefined)
      .finally(() => setDayMealsLoading(false));

  useEffect(() => {
    if (!today?.date) return;
    setDayMealsLoading(true);
    void reloadDayMeals(today.date);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [today?.date]);

  // 患者切去企微群发完消息再切回来，刷新一下今日饮食
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void reloadDayMeals(dayMealsDate);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayMealsDate]);

  useEffect(() => {
    fetchMe()
      .then((me) => {
        setPatientName(me.displayName ?? null);
        setFallbackCompanionDays(me.companionDays ?? null);
        if (me.agentName) setAgentName(me.agentName);
      })
      .catch(() => undefined);
    fetchProfile()
      .then((profile) => setMemories(agentMemories(profile.items)))
      .catch(() => undefined);
    fetchToday()
      .then(setToday)
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) onUnauthorized();
        else if (!(err instanceof ApiError && err.status === 403)) {
          setError(err instanceof Error ? err.message : '加载失败');
        }
      });
  }, [onUnauthorized]);

  const greeting = today?.greeting ?? '你好';
  const progress = today?.progress;
  const next = today?.nextItem;
  const companionDays = today?.companionDays ?? fallbackCompanionDays;
  const brief = agentBrief({ today, memories });
  /** 保存回执里的「下一餐」：今天还没到点、待记录的餐食事项 */
  const upcoming = Date.now();
  const nextMealItem = [...(today?.items ?? [])]
    .filter(
      (item) =>
        item.feedbackKind === 'record_meal' &&
        item.status === 'pending' &&
        item.scheduledAt >= upcoming,
    )
    .sort((a, b) => a.scheduledAt - b.scheduledAt)[0];

  return (
    <div className="page page-today">
      <header className="agent-head">
        <div className="agent-head__top">
          <img className="agent-head__avatar" src={ASSETS.agent} alt={`${agentName} 的形象`} />
          <div className="agent-head__who">
            <p className="agent-head__name">{agentName}</p>
            <p className="agent-head__role">你的专属健康 Agent</p>
          </div>
        </div>
        <h1 className="agent-head__title">
          {patientName ? `${patientName}，` : ''}
          {greeting}。
        </h1>
        <p className="agent-head__brief">{brief}</p>
      </header>

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      {statusHint && (
        <section className="card">
          <h2>{statusHint.title}</h2>
          <p className="muted">{statusHint.text}</p>
          {needOnboarding && (
            <button type="button" className="btn btn-primary" onClick={onStartOnboarding}>
              开始建档
            </button>
          )}
        </section>
      )}

      {today && (
        <>
          <section className="hero-card">
            <AssetSlot
              id="P02"
              ratio="4 / 3"
              radius={0}
              src={ASSETS.mealHero}
              priority
              label="今日餐食配图"
              className="hero-card__asset"
            />
            <div className="hero-card__body">
              <p className="hero-card__label">
                {agentName}陪你的第 <b>{companionDays ?? '—'}</b> 天
              </p>
              <p className="hero-card__title">今日食养</p>
              <p className="hero-card__meta">
                已完成 <b>{progress?.done ?? 0}</b> 项，还有{' '}
                <b>{progress?.pending ?? 0}</b> 项
              </p>
            </div>
          </section>

          {next ? (
            <section className="next-card">
              <span className="next-card__badge">下一件小事</span>
              <div className="next-card__main">
                <Icon name="bowl" size={30} className="next-card__icon" />
                <div className="next-card__text">
                  <p className="next-card__time">
                    {formatTime(next.scheduledAt)} {next.title}
                  </p>
                  <p className="next-card__purpose">{next.purpose}</p>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary next-card__cta"
                onClick={() => {
                  // 从「下一件小事」直接进记录面板，不再跳日历再让患者自己找
                  setCaptured(null);
                  if (next.feedbackKind === 'record_review') setSheet('review');
                  else if (next.feedbackKind === 'record_meal') setSheet('meal');
                  else onOpenCalendar();
                }}
              >
                <Icon name="camera" size={18} />
                {next.feedbackKind === 'record_review'
                  ? '记录感受'
                  : next.feedbackKind === 'record_meal'
                    ? '记录这一餐'
                    : '去打卡'}
              </button>
            </section>
          ) : (
            <section className="card">
              <h2>{today.allDone ? '今天都完成了' : '今天没有安排'}</h2>
              <p className="muted">
                {today.allDone
                  ? '做到这些已经很好了，早点休息。'
                  : '计划发布后，这里显示今天要做的事。'}
              </p>
            </section>
          )}

          <section className="section">
            <div className="section-head">
              <h2>今天的健康节奏</h2>
              <button type="button" className="link-btn" onClick={onOpenCalendar}>
                完整日历 →
              </button>
            </div>
            <ol className="timeline">
              <TimelineRows today={today} />
            </ol>
          </section>

          <section className="quick-row">
            <div
              role="button"
              tabIndex={today.quickRecord.meal ? 0 : -1}
              aria-disabled={!today.quickRecord.meal}
              className={`quick-card quick-card--shutter${today.quickRecord.meal ? '' : ' is-disabled'}`}
              style={{ backgroundImage: `url(${ASSETS.mealSquare})` }}
              onPointerDown={() => {
                if (!today.quickRecord.meal) return;
                longPressed.current = false;
                if (pressTimer.current) window.clearTimeout(pressTimer.current);
                pressTimer.current = window.setTimeout(() => {
                  longPressed.current = true;
                  videoInputRef.current?.click();
                }, 350);
              }}
              onPointerUp={() => {
                if (pressTimer.current) {
                  window.clearTimeout(pressTimer.current);
                  pressTimer.current = null;
                }
                if (!today.quickRecord.meal) return;
                if (!longPressed.current) photoInputRef.current?.click();
              }}
              onPointerCancel={() => {
                if (pressTimer.current) window.clearTimeout(pressTimer.current);
                pressTimer.current = null;
              }}
              onContextMenu={(event) => event.preventDefault()}
              onKeyDown={(event) => {
                if (!today.quickRecord.meal) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  photoInputRef.current?.click();
                }
              }}
            >
              <span className="quick-card__shade" aria-hidden="true" />
              <span className="quick-card__body">
                <span className="quick-card__title">记录这一餐</span>
                <span className="quick-card__hint">轻点拍照 · 按住录像</span>
              </span>
              <button
                type="button"
                className="quick-card__video-btn"
                disabled={!today.quickRecord.meal}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  videoInputRef.current?.click();
                }}
              >
                录像
              </button>
            </div>
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              style={{ display: 'none' }}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                setCaptured({ kind: 'image', file });
                setSheet('meal');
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
                event.target.value = '';
                if (!file) return;
                // 时长由服务端从音轨判断，客户端不读元数据（安卓 webview 对 HEVC 会卡住）
                setCaptured({ kind: 'video', file });
                setSheet('meal');
              }}
            />
            <button
              type="button"
              className="quick-card quick-card--warm"
              disabled={!today.quickRecord.review}
              onClick={() => setSheet('review')}
            >
              <Icon name="chat" size={30} className="quick-card__icon" />
              <span className="quick-card__body">
                <span className="quick-card__title">说说身体感受</span>
                <span className="quick-card__hint">今天的精神、胃口、睡眠等。</span>
              </span>
              <Icon name="chevron" size={16} className="quick-card__arrow" />
            </button>
          </section>

          <section className="section day-meals" aria-label="今日饮食">
            <div className="section-head">
              <h2>今日饮食</h2>
            </div>
            {dayMealsLoading && dayMeals.count === 0 ? (
              <p className="muted day-meals__loading">正在加载…</p>
            ) : dayMeals.count === 0 ? (
              <div className="card day-meals__empty">
                <p className="muted">
                  今天还没有记录。在服务群里发照片、语音或文字，或者点下面记一笔。
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-inline"
                  onClick={() => {
                    setCaptured(null);
                    setSheet('meal');
                  }}
                >
                  记这一餐
                </button>
              </div>
            ) : (
              <>
                <p className="day-meals__summary">
                  今天已记 {dayMeals.count} 餐
                  {dayMeals.mealTypesLabel ? `：${dayMeals.mealTypesLabel}` : ''}
                </p>
                <ul className="day-meals__list">
                  {dayMeals.meals.map((meal) => (
                    <li className="day-meal" key={meal.id}>
                      <div className="day-meal__head">
                        <span className="chip chip--done">{meal.mealLabel}</span>
                        <span className="chip chip--soft">{meal.sourceLabel}</span>
                        <span className="muted day-meal__time">{formatTime(meal.occurredAt)}</span>
                      </div>
                      <p className="day-meal__foods">
                        {meal.foods.length > 0 ? meal.foods.join('、') : '（未填写食物）'}
                      </p>
                      {meal.suspectedDuplicate && (
                        <p className="day-meal__dup">可能和另一条记录重复，团队会核对。</p>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>

          {today.relatedArticles.length > 0 && (
            <section className="article-card">
              <div className="article-card__body">
                <span className="tag-pill">与你的计划有关</span>
                <h2>{today.relatedArticles[0]!.title}</h2>
                <p className="muted">{today.relatedArticles[0]!.summary}</p>
                <button type="button" className="link-btn" onClick={onOpenNurture}>
                  食养阅读 →
                </button>
              </div>
              <AssetSlot
                id="P03"
                ratio="1 / 1"
                radius={10}
                src={ASSETS.mealSquare}
                label="文章缩略图"
                className="article-card__asset"
              />
            </section>
          )}

          <section className="team-card">
            <div className="team-card__body">
              <p className="team-card__title">专业团队一直在这里</p>
              <p className="muted">有疑问、想沟通，随时联系。</p>
            </div>
            <button type="button" className="btn btn-secondary btn-inline" onClick={onOpenTeam}>
              联系团队
            </button>
          </section>
        </>
      )}

      {notice && (
        <div className="notice notice-ok" role="status">
          {notice}
        </div>
      )}

      {sheet && (
        <RecordSheet
          mode={sheet}
          defaultMealType={
            sheet === 'meal' && today?.nextItem?.feedbackKind === 'record_meal'
              ? mealTypeForTime(today.nextItem.scheduledAt)
              : defaultMealType()
          }
          {...(sheet === 'meal' && today?.nextItem?.feedbackKind === 'record_meal'
            ? { context: { title: today.nextItem.title, scheduledAt: today.nextItem.scheduledAt } }
            : {})}
          {...(today?.nextItem && today.nextItem.feedbackKind !== 'checkin'
            ? { linkedCalendarItemId: today.nextItem.id }
            : {})}
          {...(nextMealItem
            ? { nextMeal: { scheduledAt: nextMealItem.scheduledAt, title: nextMealItem.title } }
            : {})}
          {...(captured ? { initialMedia: captured } : {})}
          onClose={() => {
            setSheet(null);
            setCaptured(null);
          }}
          onSaved={(message) => {
            setNotice(message);
            setCaptured(null);
            void fetchToday().then(setToday).catch(() => undefined);
            void reloadDayMeals(dayMealsDate);
          }}
        />
      )}

      <div className="footer-space" />
    </div>
  );
}

/** 按当前时间猜一个餐次，患者可改 */
function defaultMealType(): 'breakfast' | 'lunch' | 'dinner' | 'snack' {
  const hour = new Date().getHours();
  if (hour < 10) return 'breakfast';
  if (hour < 15) return 'lunch';
  if (hour < 21) return 'dinner';
  return 'snack';
}

/** 时间轴行：今日全部事项（按时间升序，与设计稿一致） */
function TimelineRows({ today }: { today: TodayView }) {
  const list: CalendarItemView[] = today.items ?? (today.nextItem ? [today.nextItem] : []);
  return (
    <>
      {list.map((item) => (
        <li className="timeline__row" key={item.id}>
          <span className={`timeline__dot timeline__dot--${item.status}`} aria-hidden="true" />
          <span className="timeline__time">{formatTime(item.scheduledAt)}</span>
          <span className="timeline__body">
            <span className="timeline__title">{item.title}</span>
            <span className="timeline__purpose">{item.purpose}</span>
          </span>
          {item.status !== 'pending' && (
            <span className={`chip chip--${item.status}`}>
              {STATUS_TEXT[item.status] ?? item.status}
            </span>
          )}
        </li>
      ))}
    </>
  );
}
