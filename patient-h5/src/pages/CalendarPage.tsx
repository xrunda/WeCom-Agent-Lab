/**
 * 健康日历（H05）：日历本身保持原样（节气倒计时、月历、日期条、备忘），
 * 下半部分改成「一天三餐 + 记录入口」。
 *
 * 作息/打卡类事项不再铺在页面上；记录不再被计划项绑死，
 * 用户主动拍/录/说都先记下来，餐次可改。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  ApiError,
  fetchCalendar,
  fetchMe,
  fetchRecordedDates,
  fetchRecordsForDate,
  type CalendarItemView,
  type CalendarView,
  type MealType,
  type RecordMediaView,
  type RecordView,
} from '../api.ts';
import { Icon } from '../components/Icon.tsx';
import { AssetSlot } from '../components/AssetSlot.tsx';
import { ASSETS } from '../assets.ts';
import { RecordSheet } from '../components/RecordSheet.tsx';
import { Sheet } from '../components/Sheet.tsx';
import { TabHeader } from '../components/TabHeader.tsx';
import { addMemo, loadMemos, MEMO_LABELS, memosOn, removeMemo } from '../utils/memos.ts';
import type { Memo, MemoType } from '../utils/memos.ts';
import { MEAL_LABELS } from '../utils/meals.ts';
import { almanacLine, almanacOf } from '../utils/almanac.ts';
import { nextSolarTerm, solarTermOn } from '../utils/solar-terms.ts';
import { lunarDayOf } from '../utils/lunar.ts';

const MEALS: MealType[] = ['breakfast', 'lunch', 'dinner'];
const WEEK_LABEL = ['日', '一', '二', '三', '四', '五', '六'];

function localDate(offset = 0): string {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`;
}

function dateLabel(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const parsed = new Date(year!, (month ?? 1) - 1, day ?? 1);
  return `${month}月${day}日 · 周${WEEK_LABEL[parsed.getDay()]}`;
}

function formatTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

interface Props {
  onUnauthorized: () => void;
  onBackToNurture: () => void;
  onOpenTeam: () => void;
}

interface MealDraft {
  mealType: MealType;
  suggestion?: CalendarItemView;
}

export function CalendarPage({ onUnauthorized, onBackToNurture, onOpenTeam }: Props) {
  const [calendar, setCalendar] = useState<CalendarView | null>(null);
  const [records, setRecords] = useState<RecordView[]>([]);
  const [selected, setSelected] = useState<string>(() => localDate());
  const [mealDraft, setMealDraft] = useState<MealDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [patientName, setPatientName] = useState<string | null>(null);
  const [memos, setMemos] = useState<Memo[]>(() => loadMemos());
  const [memoOpen, setMemoOpen] = useState(false);
  const [memoType, setMemoType] = useState<MemoType>('other');
  const [memoTitle, setMemoTitle] = useState('');
  /** week：一周条；month：整月展开 */
  const [expanded, setExpanded] = useState(false);
  const [previewMedia, setPreviewMedia] = useState<RecordMediaView | null>(null);
  const [previewBroken, setPreviewBroken] = useState(false);
  /** 哪天记过几餐：日历格子与周条据此标记 */
  const [recordedDates, setRecordedDates] = useState<Record<string, number>>({});

  useEffect(() => {
    fetchMe()
      .then((me) => setPatientName(me.displayName ?? null))
      .catch(() => undefined);
    // 日历只用来拿「今天/这几天建议吃什么」，不铺作息事项
    fetchCalendar()
      .then(setCalendar)
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) onUnauthorized();
        else if (!(err instanceof ApiError && err.status === 403)) {
          setError(err instanceof Error ? err.message : '加载失败');
        }
      });
  }, [onUnauthorized]);

  useEffect(() => {
    let alive = true;
    fetchRecordsForDate(selected)
      .then((items) => {
        if (alive) setRecords(items);
      })
      .catch(() => {
        if (alive) setRecords([]);
      });
    return () => {
      alive = false;
    };
  }, [selected]);

  const dayItems = useMemo(() => {
    const day = calendar?.days.find((item) => item.date === selected);
    return day?.items ?? [];
  }, [calendar, selected]);
  const days = calendar?.days ?? [];
  const today = localDate();
  const doneCount = dayItems.filter((item) => item.status === 'done').length;
  const totalCount = dayItems.filter((item) => item.status !== 'cancelled').length;
  const monthLabel = `${Number(selected.slice(0, 4))}年${Number(selected.slice(5, 7))}月`;
  const nextTerm = useMemo(() => nextSolarTerm(today), [today]);
  const monthCells = useMemo(() => {
    const year = Number(selected.slice(0, 4));
    const month = Number(selected.slice(5, 7)) - 1;
    const first = new Date(year, month, 1);
    const offset = (first.getDay() + 6) % 7;
    const start = new Date(year, month, 1 - offset);
    return Array.from({ length: 42 }, (_, index) => {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      return { date: key, inMonth: date.getMonth() === month, day: date.getDate() };
    });
  }, [selected]);
  const loadRecordedDates = (): void => {
    const from = monthCells[0]?.date;
    const to = monthCells[monthCells.length - 1]?.date;
    if (!from || !to) return;
    fetchRecordedDates(from, to)
      .then(setRecordedDates)
      .catch(() => undefined);
  };
  useEffect(() => {
    loadRecordedDates();
    // monthCells 只随选中月份变化
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  const shiftMonth = (delta: number): void => {
    const [yearText, monthText, dayText] = selected.split('-');
    const year = Number(yearText);
    const month = Number(monthText) - 1 + delta;
    const target = new Date(year, month, 1);
    const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    const day = Math.min(Number(dayText), lastDay);
    setSelected(
      `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    );
  };

  /** 每顿饭取一个「建议」事项：优先待记录的，其次最近的非取消项 */
  const suggestionFor = (mealType: MealType): CalendarItemView | undefined => {
    const candidates = dayItems.filter((item) => item.feedbackKind === 'record_meal');
    if (candidates.length === 0) return undefined;
    const mealOf = (item: CalendarItemView): MealType => {
      const hour = new Date(item.scheduledAt).getHours();
      if (hour < 10) return 'breakfast';
      if (hour < 15) return 'lunch';
      return 'dinner';
    };
    const matched = candidates.filter((item) => mealOf(item) === mealType);
    if (matched.length === 0) return undefined;
    return (
      matched.find((item) => item.status === 'pending') ??
      matched.find((item) => item.status !== 'cancelled') ??
      undefined
    );
  };

  const recordsFor = (mealType: MealType): RecordView[] =>
    records.filter(
      (record) =>
        record.kind === 'meal' &&
        (record.content as { mealType?: MealType }).mealType === mealType,
    );

  const thumbOf = (record: RecordView): RecordMediaView | undefined =>
    (record.media ?? []).find((media) => media.kind === 'image' || media.kind === 'video');

  const foodsText = (record: RecordView): string => {
    const content = record.content as {
      confirmedFoods?: Array<{ name: string; portion?: string }>;
    };
    const foods = content.confirmedFoods ?? [];
    if (foods.length > 0) {
      return foods.map((food) => (food.portion ? `${food.name}（${food.portion}）` : food.name)).join('、');
    }
    // 没填文字时，把口述转写原样展示——内容在，别显示成「未填」
    const transcript = (record.media ?? [])
      .map((item) => item.transcript?.trim())
      .find((item) => Boolean(item));
    if (transcript) return `你说的：${transcript}`;
    return '已记录（没有文字内容）';
  };

  const addMemoForDay = (): void => {
    const title = memoTitle.trim();
    if (!title) return;
    addMemo({ type: memoType, title, date: selected });
    setMemos(loadMemos());
    setMemoTitle('');
    setMemoOpen(false);
  };

  const dayMemos = memosOn(memos, selected);

  return (
    <div className="page page-calendar">
      <TabHeader
        title={patientName ? `${patientName}的健康日历` : '我的健康日历'}
        subtitle={almanacLine(almanacOf(new Date(`${selected}T12:00:00`)))}
      />

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      <div className="cal-month">
        <button type="button" className="cal-month__nav" aria-label="上个月" onClick={() => shiftMonth(-1)}>
          ‹
        </button>
        {monthLabel}
        <button type="button" className="cal-month__nav" aria-label="下个月" onClick={() => shiftMonth(1)}>
          ›
        </button>
      </div>

      <section className="term-next" aria-label="下一个节气">
        <span className="term-next__bar" aria-hidden="true" />
        <span className="term-next__name">{nextTerm.name}</span>
        <span className="term-next__rule" aria-hidden="true" />
        <span className="term-next__count">
          {nextTerm.days === 0 ? (
            <span className="term-next__today">就在今天</span>
          ) : (
            <>
              <span className="term-next__lead">还有</span>
              <span className="term-next__num">{nextTerm.days}</span>
              <span className="term-next__unit">天</span>
            </>
          )}
        </span>
        <span className="term-next__date">{nextTerm.date.slice(5).replace('-', '月')}日</span>
      </section>

      {expanded ? (
        <div className="month-grid" role="grid" aria-label="本月日历">
          {WEEK_LABEL.map((label) => (
            <span className="month-grid__weekday" key={label} role="columnheader">
              {label}
            </span>
          ))}
          {monthCells.map((cell) => (
            <DayCell
              key={cell.date}
              cell={cell}
              today={today}
              selected={selected}
              memos={memos}
              recorded={recordedDates[cell.date] ?? 0}
              onSelect={() => setSelected(cell.date)}
              onLongPress={() => setSelected(cell.date)}
            />
          ))}
        </div>
      ) : (
        <div className="week-strip" role="row" aria-label="本周">
          {days.map((day) => {
            const date = new Date(`${day.date}T00:00:00`);
            return (
              <button
                type="button"
                key={day.date}
                className={`week-day ${day.date === today ? 'today' : ''} ${day.date === selected ? 'selected' : ''}`}
                aria-current={day.date === today ? 'date' : undefined}
                aria-pressed={day.date === selected}
                onClick={() => setSelected(day.date)}
              >
                <span className="wd-label">{WEEK_LABEL[(date.getDay() + 6) % 7]}</span>
                <span className="wd-date">{date.getDate()}</span>
                <span className="wd-lunar">{cellLabel(day.date)}</span>
                {(recordedDates[day.date] ?? 0) > 0 && (
                  <span className="wd-meal" aria-label={`已记 ${recordedDates[day.date]} 餐`} />
                )}
              </button>
            );
          })}
        </div>
      )}

      <button
        type="button"
        className={`cal-expand ${expanded ? 'is-open' : ''}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? '收起月历' : '展开整月'}
        <span className="cal-expand__chevron" aria-hidden="true">
          <Icon name="chevron" size={14} />
        </span>
      </button>

      <section className="cal-greeting">
        <h2>
          <span className="accent-bar" aria-hidden="true" />
          {patientName ? `${patientName}，` : ''}
          {selected === today ? greetingOf() : `${Number(selected.slice(5, 7))}月${Number(selected.slice(8, 10))}日`}
        </h2>
        <p className="muted">今天，从一顿从容的早餐开始。</p>
      </section>

      {totalCount > 0 && (
        <div className="progress-pill">
          <span>
            今日食养 {doneCount} / {totalCount} 已完成
          </span>
          <span className="progress-pill__bar" aria-hidden="true">
            <span style={{ width: `${Math.round((doneCount / totalCount) * 100)}%` }} />
          </span>
        </div>
      )}

      <section className="section">
        <div className="section-head">
          <h2>今天吃什么</h2>
          <span className="muted">记下吃了什么就行，餐次随时可以改</span>
        </div>

        {MEALS.map((mealType) => {
          const suggestion = suggestionFor(mealType);
          const mealRecords = recordsFor(mealType);
          return (
            <article className="meal-card" key={mealType}>
              <div className="meal-card__head">
                <span className="meal-card__name">{MEAL_LABELS[mealType]}</span>
                {suggestion ? (
                  <span className="meal-card__advice">
                    {suggestion.title}
                    {suggestion.method ? `：${suggestion.method}` : suggestion.purpose ? `：${suggestion.purpose}` : ''}
                  </span>
                ) : (
                  <span className="meal-card__advice muted">还没有建议，也可以先记</span>
                )}
              </div>

              {mealRecords.map((record) => {
                const thumb = thumbOf(record);
                return (
                  <div className="meal-card__record" key={record.id}>
                    {thumb ? (
                      thumb.kind === 'image' ? (
                        <img className="meal-card__thumb" src={`/zhiban/h5/media/${thumb.id}`} alt={`${MEAL_LABELS[mealType]}记录`} />
                      ) : (
                        <button
                          type="button"
                          className={`meal-card__thumb${thumb.posterKey ? '' : ' meal-card__thumb--play'}`}
                          aria-label="播放这餐的视频或语音"
                          onClick={() => {
                            setPreviewBroken(false);
                            setPreviewMedia(thumb);
                          }}
                        >
                          {thumb.posterKey ? (
                            <img
                              className="meal-card__poster"
                              src={`/zhiban/h5/media/${thumb.id}?poster=1`}
                              alt={`${MEAL_LABELS[mealType]}视频封面`}
                            />
                          ) : (
                            <span aria-hidden="true">▶</span>
                          )}
                          <span className="meal-card__play-badge" aria-hidden="true">
                            ▶
                          </span>
                          {!thumb.posterKey && <span>{thumb.kind === 'video' ? '视频' : '语音'}</span>}
                        </button>
                      )
                    ) : (
                      <span className="meal-card__thumb meal-card__thumb--empty" aria-hidden="true">
                        <Icon name="bowl" size={20} />
                      </span>
                    )}
                    <div className="meal-card__record-body">
                      <span>{foodsText(record)}</span>
                      <span className="muted">{formatTime(record.occurredAt)} 已记录</span>
                    </div>
                  </div>
                );
              })}

              <button
                type="button"
                className={`btn ${mealRecords.length > 0 ? 'btn-secondary' : 'btn-primary'} btn-inline meal-card__cta`}
                onClick={() => setMealDraft({ mealType, ...(suggestion ? { suggestion } : {}) })}
              >
                {mealRecords.length > 0 ? '再记一份' : '记录这一餐'}
              </button>
            </article>
          );
        })}
      </section>

      <section className="section">
        <div className="section-head">
          <h2>这一天的备忘</h2>
          <button type="button" className="link-btn" onClick={() => setMemoOpen(true)}>
            + 添加备忘
          </button>
        </div>
        {dayMemos.length === 0 ? (
          <p className="muted">记生日、复查、家里的事都可以放这里。</p>
        ) : (
          <ul className="memo-list">
            {dayMemos.map((memo) => (
              <li className="memo-item" key={memo.id}>
                <span className="memo-item__type">{MEMO_LABELS[memo.type]}</span>
                <span className="memo-item__title">{memo.title}</span>
                <button
                  type="button"
                  className="link-btn memo-item__remove"
                  onClick={() => {
                    removeMemo(memo.id);
                    setMemos(loadMemos());
                  }}
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {calendar?.dailyTip && (
        <section className="tip-card">
          <div className="tip-card__body">
            <span className="tip-card__pill">今日食养提示</span>
            <h2>{calendar.dailyTip.title}</h2>
            <p className="tip-card__text">{calendar.dailyTip.text}</p>
            <button type="button" className="link-btn tip-card__link" onClick={onBackToNurture}>
              了解这条安排的食养思路 →
            </button>
          </div>
          <AssetSlot
            id="I01"
            ratio="1 / 1"
            radius={12}
            src={ASSETS.mealSquare}
            label="食养配图"
            className="tip-card__asset"
          />
        </section>
      )}

      <div className="team-line">
        <button type="button" className="link-btn team-line__btn" onClick={onOpenTeam}>
          <Icon name="headset" size={20} />
          联系专业团队
          <Icon name="chevron" size={14} />
        </button>
      </div>

      {notice && (
        <div className="notice notice-ok" role="status">
          {notice}
        </div>
      )}

      {mealDraft && (
        <RecordSheet
          mode="meal"
          defaultMealType={mealDraft.mealType}
          {...(mealDraft.suggestion && mealDraft.suggestion.status === 'pending'
            ? { linkedCalendarItemId: mealDraft.suggestion.id }
            : {})}
          context={{
            title: mealDraft.suggestion?.title ?? MEAL_LABELS[mealDraft.mealType],
            scheduledAt: mealDraft.suggestion?.scheduledAt ?? Date.now(),
          }}
          onClose={() => setMealDraft(null)}
          onSaved={(_message) => {
            setNotice(`${MEAL_LABELS[mealDraft.mealType]}已保存`);
            setMealDraft(null);
            void fetchRecordsForDate(selected).then(setRecords).catch(() => undefined);
            loadRecordedDates();
          }}
        />
      )}

      {previewMedia && (
        <Sheet open onClose={() => setPreviewMedia(null)} label="这餐的记录">
          {previewMedia.kind === 'video' ? (
            previewBroken ? (
              <div className="capture-card__video-fallback">
                <span className="capture-card__video-emoji" aria-hidden="true">🎬</span>
                <strong>这台设备无法播放这种视频格式</strong>
                <span className="muted">视频已保存，可以在控制台查看；下面是转写内容。</span>
              </div>
            ) : (
              <video
                className="meal-preview"
                src={`/zhiban/h5/media/${previewMedia.id}?playback=1`}
                controls
                playsInline
                autoPlay
                onError={() => setPreviewBroken(true)}
              />
            )
          ) : (
            <audio className="meal-preview" src={`/zhiban/h5/media/${previewMedia.id}?playback=1`} controls autoPlay />
          )}
          {previewMedia.transcript ? (
            <p className="muted">你说的：{previewMedia.transcript}</p>
          ) : null}
          <div className="sheet__actions">
            <button type="button" className="btn btn-ghost" onClick={() => setPreviewMedia(null)}>
              关闭
            </button>
          </div>
        </Sheet>
      )}

      {memoOpen && (
        <Sheet open onClose={() => setMemoOpen(false)} label="添加备忘">
          <h2>记一件重要的事</h2>
          <p className="muted">{dateLabel(selected)}</p>
          <div className="sheet__row">
            {(Object.keys(MEMO_LABELS) as MemoType[]).map((type) => (
              <button
                key={type}
                type="button"
                className={`btn btn-inline ${memoType === type ? 'btn-primary' : 'btn-secondary'}`}
                aria-pressed={memoType === type}
                onClick={() => setMemoType(type)}
              >
                {MEMO_LABELS[type]}
              </button>
            ))}
          </div>
          <div className="field">
            <label htmlFor="memo-title">写一句提醒自己的话</label>
            <input
              id="memo-title"
              value={memoTitle}
              onChange={(event) => setMemoTitle(event.target.value)}
              placeholder="例如：下周三复查"
              maxLength={30}
            />
          </div>
          <div className="sheet__actions">
            <button type="button" className="btn btn-primary" onClick={addMemoForDay}>
              保存备忘
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setMemoOpen(false)}>
              关闭
            </button>
          </div>
        </Sheet>
      )}

      <div className="footer-space" />
    </div>
  );
}


/** 格子里的小字：节气优先，其次农历 */
function cellLabel(date: string): string {
  return solarTermOn(date) ?? lunarDayOf(date).label ?? '';
}

function greetingOf(now = new Date()): string {
  const hour = now.getHours();
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function DayCell({
  cell,
  today,
  selected,
  memos,
  recorded,
  onSelect,
  onLongPress,
}: {
  cell: { date: string; inMonth: boolean; day: number };
  today: string;
  selected: string;
  memos: Memo[];
  /** 这天记了几餐；0 表示没记 */
  recorded: number;
  onSelect: () => void;
  onLongPress: () => void;
}) {
  const timer = useRef<number | null>(null);
  const fired = useRef(false);
  const clear = (): void => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };
  const start = (): void => {
    fired.current = false;
    clear();
    timer.current = window.setTimeout(() => {
      fired.current = true;
      onLongPress();
    }, 600);
  };
  const hasMemo = memosOn(memos, cell.date).length > 0;
  const term = solarTermOn(cell.date);
  const label = term ?? lunarDayOf(cell.date).label ?? '';
  return (
    <button
      type="button"
      role="gridcell"
      className={[
        'day-cell',
        cell.inMonth ? '' : 'day-cell--outside',
        cell.date === today ? 'day-cell--today' : '',
        cell.date === selected ? 'day-cell--selected' : '',
        term ? 'day-cell--term' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      aria-current={cell.date === today ? 'date' : undefined}
      aria-label={`${cell.date}${label ? ` ${label}` : ''}${hasMemo ? ' 有备忘' : ''}${recorded > 0 ? ` 已记 ${recorded} 餐` : ''}`}
      onPointerDown={start}
      onPointerUp={clear}
      onPointerLeave={clear}
      onContextMenu={(event) => {
        event.preventDefault();
        onLongPress();
      }}
      onClick={() => {
        if (fired.current) {
          fired.current = false;
          return;
        }
        onSelect();
      }}
    >
      <span className="day-cell__solar">{cell.day}</span>
      <span className="day-cell__lunar">{label}</span>
      {hasMemo && <span className="day-cell__memo" aria-hidden="true" />}
      {recorded > 0 && <span className="day-cell__meal" aria-hidden="true" />}
    </button>
  );
}
