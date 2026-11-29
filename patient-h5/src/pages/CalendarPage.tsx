/**
 * 健康日历（H05）：一天三餐吃什么、记了没有。
 *
 * 产品口径：这一页只做「今天吃了什么 + 今天的备忘」，不做吃喝拉撒全管理。
 * 计划里的作息/打卡类事项不再铺在这里；每顿饭一张卡片，主按钮只有「记录」。
 * 没有计划项时也能直接记——用户主动上传数据是好事，不拿规则拦。
 */
import { useEffect, useMemo, useState } from 'react';

import {
  ApiError,
  fetchCalendar,
  fetchMe,
  fetchRecordsForDate,
  type CalendarItemView,
  type CalendarView,
  type MealType,
  type RecordMediaView,
  type RecordView,
} from '../api.ts';
import { Icon } from '../components/Icon.tsx';
import { RecordSheet } from '../components/RecordSheet.tsx';
import { Sheet } from '../components/Sheet.tsx';
import { TabHeader } from '../components/TabHeader.tsx';
import { addMemo, loadMemos, MEMO_LABELS, memosOn, removeMemo } from '../utils/memos.ts';
import type { Memo, MemoType } from '../utils/memos.ts';
import { MEAL_LABELS } from '../utils/meals.ts';
import { almanacLine, almanacOf } from '../utils/almanac.ts';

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

export function CalendarPage({ onUnauthorized, onOpenTeam }: Props) {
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
    return '已记录（未填食物）';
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

      <section className="day-bar">
        <button
          type="button"
          className="day-bar__nav"
          aria-label="前一天"
          onClick={() => {
            const date = new Date(`${selected}T12:00:00`);
            date.setDate(date.getDate() - 1);
            setSelected(localDateFrom(date));
          }}
        >
          ‹
        </button>
        <div className="day-bar__label">
          <strong>{dateLabel(selected)}</strong>
          {selected !== localDate() && (
            <button type="button" className="link-btn" onClick={() => setSelected(localDate())}>
              回到今天
            </button>
          )}
        </div>
        <button
          type="button"
          className="day-bar__nav"
          aria-label="后一天"
          onClick={() => {
            const date = new Date(`${selected}T12:00:00`);
            date.setDate(date.getDate() + 1);
            setSelected(localDateFrom(date));
          }}
        >
          ›
        </button>
      </section>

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
                        <video
                          className="meal-card__thumb"
                          src={`/zhiban/h5/media/${thumb.id}`}
                          muted
                          playsInline
                          preload="metadata"
                        />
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
          }}
        />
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

function localDateFrom(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`;
}
