/**
 * 患者端 H5 根组件（PH5-03：四导航骨架 + 建档流程）。
 *
 * 流程（PRD §4）：登录/兑换 → 授权 → 食养主张（可跳过）→ 分步建档 → 主应用。
 * 主应用四导航：今天 / 日历 / 食养 / 我的（区块固定、缺数据显示占位）。
 *
 * 邀请 code 处理（契约 api §1.7，A01）：从 ?code= 读取后立即清理 URL，
 * 只存内存，不写 localStorage。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, fetchMe, isDemoMode, logout, reportEvent } from './api.ts';
import type { MeResponse, ProfileStatusView } from './api.ts';
import { CalendarPage } from './pages/CalendarPage.tsx';
import { ConsentsPage } from './pages/ConsentsPage.tsx';
import { InviteLoginPage } from './pages/InviteLoginPage.tsx';
import { MePage } from './pages/MePage.tsx';
import { NurturePage } from './pages/NurturePage.tsx';
import { PlanPage } from './pages/PlanPage.tsx';
import { TeamPage } from './pages/TeamPage.tsx';
import { RecordsPage } from './pages/RecordsPage.tsx';
import { PrefsPage } from './pages/PrefsPage.tsx';
import { Icon, type IconName } from './components/Icon.tsx';
import { ArticlePage } from './pages/ArticlePage.tsx';
import { PrivacyPage } from './pages/PrivacyPage.tsx';
import { OnboardingWizard } from './pages/OnboardingWizard.tsx';
import { TodayPage } from './pages/TodayPage.tsx';

type Stage = 'boot' | 'login' | 'consents' | 'manifesto' | 'onboarding' | 'privacy' | 'plan' | 'team' | 'records' | 'prefs' | 'article' | 'app';
type Tab = 'today' | 'calendar' | 'nurture' | 'me';

/** 底栏四个 tab：顺序即指示器的滑动轨道，新增 tab 只需在这里追加 */
const TABS: ReadonlyArray<{ key: Tab; label: string; icon: IconName }> = [
  { key: 'today', label: '今天', icon: 'home' },
  { key: 'calendar', label: '日历', icon: 'calendar' },
  { key: 'nurture', label: '食养', icon: 'bowl' },
  { key: 'me', label: '我的', icon: 'user' },
];

/** 从地址栏提取一次性邀请码并立即清理 URL（不进入历史与分享链接） */
export function extractInviteCode(): string | null {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  if (code) {
    params.delete('code');
    const rest = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`,
    );
  }
  return code;
}

export function App() {
  const [stage, setStage] = useState<Stage>('boot');
  const [tab, setTab] = useState<Tab>('today');
  const [me, setMe] = useState<MeResponse | null>(null);
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [articleId, setArticleId] = useState<string | null>(null);

  const toLogin = useCallback(() => {
    setStage('login');
  }, []);

  const refreshMeRef = useRef<() => Promise<string | null>>(async () => null);

  // 切页或切 tab 后回到顶部：否则从页面底部进入新页面时，顶部标题与返回键都在视口外
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [stage, tab]);

  // 启动：抽邀请码 → 探测会话 → 决定进入授权、建档还是主应用
  useEffect(() => {
    const code = extractInviteCode();
    if (code) setInviteCode(code);
    fetchMe()
      .then((value) => {
        setMe(value);
        // 回访用户：会话有效且已授权，按建档状态分流
        // 回访用户：未完成建档的先看主张页（可跳过），再进建档
        setStage(
          value.status === 'profile_incomplete' || value.status === 'data_pending'
            ? 'manifesto'
            : 'app',
        );
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 403) {
          // 会话有效但 service_basic 未授权（或已撤回）
          setStage('consents');
          return;
        }
        setStage('login');
      });
  }, []);

  /** 供子组件使用的稳定引用：避免行内箭头函数导致 effect 反复触发（曾造成 /me 无限轮询） */
  const refreshMeStable = useCallback((): void => {
    void refreshMeRef.current();
  }, []);

  const refreshMe = useCallback(async (): Promise<string | null> => {
    try {
      const value = await fetchMe();
      setMe(value);
      return value.status;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setStage('login');
        return 'login';
      }
      return null;
    }
  }, []);

  refreshMeRef.current = refreshMe;

  const onLoggedIn = (usedInvite: boolean): void => {
    if (usedInvite) setInviteCode(null);
    // 会话开始事件由服务端在兑换/登录时记录，前端不重复上报
    setMe(null); // 新登录：丢弃上一个患者的残留状态
    // 已授权过的患者直接进主流程：授权页只在真正缺授权（403）时出现，
    // 不让每次登录都先做一遍五项勾选。逐项授权仍可在「我的 → 隐私与授权」里管理。
    void (async () => {
      const status = await refreshMe();
      if (status === 'login') return;
      if (status === null) {
        setStage('consents');
        return;
      }
      setStage(status === 'profile_incomplete' || status === 'data_pending' ? 'manifesto' : 'app');
    })();
  };

  const onOnboardingDone = async (_status: ProfileStatusView): Promise<void> => {
    void reportEvent('h5.profile_step_complete', { itemId: 'wizard_done' });
    const next = await refreshMe();
    setStage(next === 'login' ? 'login' : 'app');
  };

  if (stage === 'boot') {
    return (
      <div className="page page-center">
        <div className="boot-card" role="status" aria-label="正在加载">
          <div className="logo-mark" aria-hidden="true" />
          <p className="muted">正在进入知伴健康…</p>
        </div>
      </div>
    );
  }

  if (stage === 'login') {
    return <InviteLoginPage inviteCode={inviteCode} onDone={onLoggedIn} />;
  }

  if (stage === 'consents') {
    return (
      <ConsentsPage
        onUnauthorized={toLogin}
        onDone={() => {
          // 必须重新拉 /me：启动 403 路径下 me 为 null，靠旧值会误判为需建档
          void (async () => {
            const status = await refreshMe();
            if (status === 'login') return;
            if (status === 'profile_incomplete' || status === 'data_pending' || status === null) {
              setStage('manifesto');
            } else {
              setStage('app');
            }
          })();
        }}
      />
    );
  }

  if (stage === 'privacy') {
    return <PrivacyPage onUnauthorized={toLogin} onDone={() => setStage('app')} />;
  }

  if (stage === 'article' && articleId) {
    return (
      <ArticlePage articleId={articleId} onBack={() => setStage('app')} onUnauthorized={toLogin} />
    );
  }

  if (stage === 'records') {
    return <RecordsPage onBack={() => setStage('app')} onUnauthorized={toLogin} />;
  }

  if (stage === 'prefs') {
    return <PrefsPage onBack={() => setStage('app')} onUnauthorized={toLogin} />;
  }

  if (stage === 'team') {
    return <TeamPage onBack={() => setStage('app')} onUnauthorized={toLogin} />;
  }

  if (stage === 'plan') {
    return (
      <PlanPage
        onBack={() => setStage('app')}
        onAdjust={() => undefined}
        onOpenCalendar={() => {
          setTab('calendar');
          setStage('app');
        }}
        onUnauthorized={toLogin}
      />
    );
  }

  if (stage === 'manifesto') {
    // PRD §4：主张页在建档之前，可跳过；跳过不等于完成建档
    const nextStage = (): void => {
      setStage(me?.status === 'profile_incomplete' || me?.status === 'data_pending' ? 'onboarding' : 'app');
    };
    return (
      <NurturePage
        intro
        onStart={nextStage}
        onSkip={nextStage}
        onUnauthorized={toLogin}
      />
    );
  }

  if (stage === 'onboarding') {
    return (
      <OnboardingWizard
        onUnauthorized={toLogin}
        onDone={(status) => void onOnboardingDone(status)}
        onExit={() => setStage('app')}
      />
    );
  }

  // ---------- 主应用：四导航 ----------
  const activeTabIndex = Math.max(
    0,
    TABS.findIndex((item) => item.key === tab),
  );

  return (
    <div>
      {tab === 'today' && (
        <TodayPage
          statusHint={statusHintFor(me)}
          needOnboarding={me?.status === 'profile_incomplete' || me?.status === 'data_pending'}
          onStartOnboarding={() => setStage('onboarding')}
          onOpenCalendar={() => setTab('calendar')}
          onOpenNurture={() => setTab('nurture')}
          onOpenTeam={() => setStage('team')}
          onUnauthorized={toLogin}
        />
      )}
      {tab === 'calendar' && (
        <CalendarPage
          onUnauthorized={toLogin}
          onBackToNurture={() => setTab('nurture')}
          onOpenTeam={() => setStage('team')}
        />
      )}
      {tab === 'nurture' && (
        <NurturePage
          onUnauthorized={toLogin}
          onOpenArticle={(id) => {
            setArticleId(id);
            setStage('article');
          }}
        />
      )}
      {tab === 'me' && (
        <MePage
          me={me}
          fallbackStats={demoStatsFor(me)}
          planSummary={planSummaryFor(me)}
          onLogout={async () => {
            try {
              await logout();
            } catch {
              // 会话已失效也走本地清理
            }
            setMe(null);
            setStage('login');
          }}
          onStartOnboarding={() => setStage('onboarding')}
          onOpenPlan={() => setStage('plan')}
          onOpenRecords={() => setStage('records')}
          onOpenTeam={() => setStage('team')}
          onOpenPrefs={() => setStage('prefs')}
          onOpenConsents={() => setStage('consents')}
          onOpenPrivacy={() => setStage('privacy')}
          onChanged={refreshMeStable}
        />
      )}
      <nav className="tabbar" aria-label="主导航">
        <div className="tabbar-items">
          {/*
            指示器是一个独立滑块：外层占满一个 tab 的宽度，按当前下标做 transform 过渡，
            内层白胶囊在切换时整体滑到新位置；文字只显示在胶囊里，随胶囊一起出现。
          */}
          <span
            className="tabbar-indicator"
            aria-hidden="true"
            style={{
              width: `${100 / TABS.length}%`,
              transform: `translateX(${activeTabIndex * 100}%)`,
            }}
          >
            <span className="tabbar-pill" />
          </span>
          {TABS.map((item) => (
            <TabButton
              key={item.key}
              active={tab === item.key}
              onClick={() => setTab(item.key)}
              label={item.label}
              icon={item.icon}
            />
          ))}
        </div>
      </nav>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  label,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  icon: IconName;
}) {
  return (
    <button
      type="button"
      className={active ? 'active' : ''}
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
    >
      <Icon name={icon} size={24} strokeWidth={active ? 2 : 1.6} />
      <span className="tab-label">{label}</span>
    </button>
  );
}

/** 计划未就绪时在首页顶部给出的说明（PRD H03「无计划显示准备中」） */
function statusHintFor(me: MeResponse | null): { title: string; text: string } | null {
  switch (me?.status) {
    case 'profile_incomplete':
      return { title: '先完成建档', text: '回答几个小问题，我们才能为你准备合适的计划。' };
    case 'data_pending':
      return { title: '资料待补充', text: '有需要核对的信息，补充完成后开始准备计划。' };
    case 'plan_generating':
      return {
        title: '正在为你准备计划',
        text: '资料已收到，团队正在准备你的健康计划；完成后这里会显示今天的行动。',
      };
    case 'plan_suspended':
      return { title: '计划已暂停', text: '团队暂停了当前计划，如需了解请联系顾问。' };
    case 'service_paused':
      return { title: '服务已暂停', text: '当前服务暂停中，历史内容仍可查看。' };
    default:
      return null;
  }
}

/**
 * 演示模式的统计与计划摘要。
 * 真实接口目前不返回这两项（PH5-10 前），返回 undefined 让页面显示占位「—」，
 * 不用静态数字伪装真实统计（PRD §3.1）。
 */
function demoStatsFor(me: MeResponse | null): { meals?: number; reviews?: number } | undefined {
  if (!isDemoMode() || !me) return undefined;
  return { meals: 12, reviews: 4 };
}

function planSummaryFor(me: MeResponse | null): { name: string; stage: string } | null {
  if (!me) return null;
  if (isDemoMode()) return { name: '食养陪伴', stage: '第 1 周 · 建立饮食节奏' };
  if (!me.plan) return null;
  return {
    name: '食养陪伴',
    stage: me.plan.stageGoal?.trim() || '点开计划查看本阶段食养重点',
  };
}
