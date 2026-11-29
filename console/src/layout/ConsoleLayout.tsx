/**
 * 控制台外壳：自绘侧栏（滑动选中指示器 / 折叠 / 手风琴分组），
 * 全部导航仍然来自 `buildMenuItems`，权限与称谓逻辑不变。
 */
import { LogoutOutlined, MenuFoldOutlined, MenuOutlined, MenuUnfoldOutlined } from '@ant-design/icons';
import { Badge, Dropdown, Tooltip } from 'antd';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';

import logoUrl from '../assets/zhiban-logo.png';
import { useAuth, useTerm } from '../auth/AuthContext.tsx';
import { isMockMode } from '../mock/api.ts';
import { useAlertCount } from '../pages/alerts/useAlertCount.ts';
import { buildMenuItems, findMenuTrail } from './menu.tsx';
import type { MenuDataItem } from '@ant-design/pro-components';
import { TenantTermControl } from './TenantTermControl.tsx';
import './console-layout.css';

function isActive(pathname: string, path?: string): boolean {
  if (!path || path === '/') return false;
  return pathname === path || pathname.startsWith(`${path}/`);
}

/** 当前路径落在哪个分组里（用于默认展开该分组） */
function groupOf(items: MenuDataItem[], pathname: string): MenuDataItem | undefined {
  for (const item of items) {
    if (item.type === 'group' && (item.children ?? []).some((child) => childHasPath(child, pathname))) {
      return item;
    }
  }
  return undefined;
}

function childHasPath(item: MenuDataItem, pathname: string): boolean {
  if (isActive(pathname, item.path)) return true;
  return (item.children ?? []).some((child) => childHasPath(child, pathname));
}

export function ConsoleLayout() {
  const { session, tenant, loading, signOut } = useAuth();
  const term = useTerm();
  const location = useLocation();
  const navigate = useNavigate();
  const alertCount = useAlertCount();
  const isDesktop = useIsDesktop();

  const menuItems = useMemo(() => buildMenuItems(term), [term]);
  const activeGroup = groupOf(menuItems, location.pathname);
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  /** 手风琴：同时只展开一个分组；默认展开当前页所在分组 */
  const [openGroup, setOpenGroup] = useState<string | null>(
    activeGroup?.key != null ? String(activeGroup.key) : null,
  );
  const navRef = useRef<HTMLElement | null>(null);
  const [indicator, setIndicator] = useState<{ top: number; height: number } | null>(null);

  useEffect(() => {
    setOpenGroup(activeGroup?.key != null ? String(activeGroup.key) : null);
    setMobileOpen(false);
  }, [location.pathname, activeGroup]);

  // 滑动指示器：量出当前选中项在导航里的位置，CSS 负责过渡
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const measure = (): void => {
      const active = nav.querySelector<HTMLElement>('[data-active="true"]');
      if (!active) {
        setIndicator(null);
        return;
      }
      // 不能用 offsetTop：选中项在展开的分组里时，offsetParent 会变成分组的动画容器，
      // 量出来永远接近 0（真实踩过）。按视口坐标换算，再加上导航自身滚动量。
      const navRect = nav.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      setIndicator({
        top: activeRect.top - navRect.top + nav.scrollTop,
        height: activeRect.height,
      });
    };
    measure();
    // 分组展开有 180ms 的位移动画，动画结束后再量一次，避免指示器停在高 3px 的位置。
    const timers = [60, 220].map((ms) => window.setTimeout(measure, ms));
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    window.addEventListener('resize', measure);
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [location.pathname, openGroup, collapsed, isDesktop]);

  if (loading) {
    return (
      <div className="app-loading">
        <span className="app-loading-text">正在加载控制台…</span>
      </div>
    );
  }

  if (!session || !tenant) return null;

  const trail = findMenuTrail(menuItems, location.pathname);

  const modeChip = (
    <span className={['mode-chip', isMockMode ? 'is-mock' : 'is-live'].join(' ')}>
      <span className="mode-chip-dot" aria-hidden="true" />
      <span className="mode-chip-name">{isMockMode ? 'MOCK' : 'LIVE'}</span>
      <span className="mode-chip-sub">{isMockMode ? '示例数据' : '真实接口'}</span>
    </span>
  );

  const accountMenu = (
    <Dropdown
      menu={{
        items: [
          { key: 'role', disabled: true, label: `角色：${roleName(session.account.role)}` },
          { type: 'divider' },
          { key: 'logout', label: '退出登录', icon: <LogoutOutlined /> },
        ],
        onClick: ({ key }) => {
          if (key === 'logout') void signOut().then(() => navigate('/login'));
        },
      }}
    >
      <button
        type="button"
        className="avatar-trigger"
        aria-label={`${session.account.displayName}，${roleName(session.account.role)}，打开账号菜单`}
      >
        {session.account.displayName.slice(0, 1)}
      </button>
    </Dropdown>
  );

  const renderLeaf = (item: MenuDataItem, depth: 0 | 1 | 2 = 0): ReactNode => {
    const active = isActive(location.pathname, item.path);
    const showAlertBadge = item.path === '/alerts' && alertCount > 0;
    const depthClass = depth === 1 ? ' nav-item--sub' : depth === 2 ? ' nav-item--nested' : '';
    const body = (
      <Link
        to={item.path ?? '/dashboard'}
        className={`nav-item${depthClass}${active ? ' is-active' : ''}`}
        data-active={active ? 'true' : 'false'}
        aria-current={active ? 'page' : undefined}
        onClick={() => setMobileOpen(false)}
      >
        <span className="nav-item__icon" aria-hidden="true">
          {item.icon}
        </span>
        {!collapsed ? (
          <span className="nav-item__text">
            {item.name}
            {showAlertBadge ? <Badge count={alertCount} size="small" /> : null}
            {item.soon ? <span className="menu-soon-flag">即将</span> : null}
          </span>
        ) : null}
      </Link>
    );
    if (!collapsed) return body;
    return (
      <Tooltip key={item.path} title={item.name} placement="right">
        {body}
      </Tooltip>
    );
  };

  return (
    <div className={`console-shell${collapsed ? ' is-collapsed' : ''}${mobileOpen ? ' is-mobile-open' : ''}`}>
      <aside className="console-sider">
        <Link to="/dashboard" className="console-brand" aria-label="知伴健康 Agent 工作台" onClick={() => setMobileOpen(false)}>
          <img src={logoUrl} alt="" />
        </Link>

        <button
          type="button"
          className="sider-collapse"
          aria-label={collapsed ? '展开侧边栏' : '折叠侧边栏'}
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
        </button>

        <nav className="console-nav" aria-label="主导航" ref={navRef}>
          <span
            className="nav-indicator"
            aria-hidden="true"
            style={{
              opacity: indicator ? 1 : 0,
              transform: `translateY(${indicator?.top ?? 0}px)`,
              height: indicator?.height ?? 0,
            }}
          />
          {collapsed
            ? menuItems.map((item) => {
                if (item.type !== 'group') {
                  return <Fragment key={item.path}>{renderLeaf(item)}</Fragment>;
                }
                const leaves = (item.children ?? []).flatMap((child) =>
                  child.children && child.children.length > 0 ? child.children : [child],
                );
                return (
                  <section className="nav-group" key={String(item.key ?? item.name)}>
                    {leaves.map((leaf) => (
                      <Fragment key={leaf.path}>{renderLeaf(leaf)}</Fragment>
                    ))}
                  </section>
                );
              })
            : menuItems.map((item) => {
                if (item.type !== 'group') return <div key={item.path}>{renderLeaf(item)}</div>;
                const key = String(item.key ?? item.name);
                const open = openGroup === key;
                return (
                  <section className="nav-group" key={key}>
                    <button
                      type="button"
                      className={`nav-group__head${open ? ' is-open' : ''}`}
                      aria-expanded={open}
                      onClick={() => setOpenGroup((current) => (current === key ? null : key))}
                    >
                      <span>{item.name}</span>
                      <span className="nav-group__chevron" aria-hidden="true">
                        ⌄
                      </span>
                    </button>
                    {open ? (
                      <div className="nav-group__items">
                        {(item.children ?? []).map((child) =>
                          child.children && child.children.length > 0 ? (
                            <div key={child.key ?? child.name} className="nav-subgroup">
                              <span className="nav-subgroup__title">{child.name}</span>
                              {child.children.map((grand) => (
                                <Fragment key={grand.path}>{renderLeaf(grand, 2)}</Fragment>
                              ))}
                            </div>
                          ) : (
                            <Fragment key={child.path}>{renderLeaf(child, 1)}</Fragment>
                          ),
                        )}
                      </div>
                    ) : null}
                  </section>
                );
              })}
        </nav>

        <div className="console-sider-footer">
          <span>知伴健康 Agent · P1</span>
          <span>{isMockMode ? 'MOCK 示例数据' : 'LIVE 真实接口'}</span>
        </div>
      </aside>

      {mobileOpen ? (
        <button
          type="button"
          className="sider-scrim"
          aria-label="关闭导航"
          onClick={() => setMobileOpen(false)}
        />
      ) : null}

      <div className="console-main">
        <header className="console-topbar">
          {!isDesktop ? (
            <button
              type="button"
              className="topbar-menu"
              aria-label="打开导航"
              onClick={() => setMobileOpen(true)}
            >
              <MenuOutlined />
            </button>
          ) : null}
          <nav className="console-crumbs" aria-label="面包屑">
            {trail.map((name, index) => (
              <Fragment key={`${name}-${index}`}>
                {index > 0 ? <span className="console-crumbs-sep">/</span> : null}
                <span className={index === trail.length - 1 ? 'is-current' : undefined}>{name}</span>
              </Fragment>
            ))}
          </nav>
          <div className="console-topbar-actions">
            <TenantTermControl />
            {modeChip}
            {accountMenu}
          </div>
        </header>
        {isMockMode ? (
          <div className="demo-banner" role="status">
            <span className="demo-banner-label">示例数据</span>
            <span>
              当前为演示模式：本控制台所有数据均为虚构示例，不代表真实客户、真实群或真实草稿。
              切换 LIVE 模式查看真实数据。
            </span>
          </div>
        ) : null}
        <main className="console-content">
          <Outlet />
        </main>
        <footer className="console-footer">
          <span>知伴健康 Agent · P1 控制台</span>
          <span>{isMockMode ? '当前为 mock 模式，数据为虚构示例' : '已连接真实接口'}</span>
        </footer>
      </div>
    </div>
  );
}

/** 与设计稿断点保持一致（768px），不依赖测试环境的 matchMedia stub。 */
function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(() => window.innerWidth >= 768);

  useEffect(() => {
    const onResize = () => setIsDesktop(window.innerWidth >= 768);
    window.addEventListener('resize', onResize);
    onResize();
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return isDesktop;
}

function roleName(role: string): string {
  if (role === 'admin') return '机构管理员';
  if (role === 'supervisor') return '主管';
  return '只读';
}
