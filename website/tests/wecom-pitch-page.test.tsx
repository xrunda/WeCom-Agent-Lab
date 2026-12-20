import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { SiteFooter } from '../src/components/SiteChrome';
import { WecomPitchPage } from '../src/pages/WecomPitchPage';
import { PAGE_META, WECOM_CONTACT_URL } from '../src/site';

describe('企业微信说明页', () => {
  it('展示核心口径、30 秒稿与分角色话术', () => {
    render(
      <MemoryRouter>
        <WecomPitchPage />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole('heading', { level: 1, name: /客户还在个人微信/ }),
    ).toHaveTextContent('机构用企业微信');
    expect(screen.getByText('30 秒电梯稿')).toBeInTheDocument();
    expect(screen.getByText('3 分钟完整说服稿')).toBeInTheDocument();
    expect(screen.getByText('对机构负责人')).toBeInTheDocument();
    expect(screen.getByText('对顾问')).toBeInTheDocument();
    expect(screen.getByText('对终端客户 / 患者')).toBeInTheDocument();
    expect(screen.getAllByText(/个人微信是获客和人情/).length).toBeGreaterThan(0);
    expect(screen.getByText(/客户不用下载新 App/)).toBeInTheDocument();
  });

  it('包含异议处理、演示动线、迁移路径与表达红线', () => {
    render(
      <MemoryRouter>
        <WecomPitchPage />
      </MemoryRouter>,
    );
    expect(screen.getByText('常见异议处理')).toBeInTheDocument();
    expect(screen.getByText(/能不能一键把个人微信好友搬到企业微信/)).toBeInTheDocument();
    expect(screen.getByText('现场演示动线')).toBeInTheDocument();
    expect(screen.getByText('建议的迁移路径')).toBeInTheDocument();
    expect(screen.getByText('表达红线与合规提醒')).toBeInTheDocument();
    expect(screen.getByText(/不能自动读取个人微信好友/)).toBeInTheDocument();
  });

  it('预约按钮直连企微获客链接，页尾有入口', () => {
    render(
      <MemoryRouter>
        <WecomPitchPage />
        <SiteFooter />
      </MemoryRouter>,
    );
    const links = screen.getAllByRole('link', { name: /预约(演示|体验)/ });
    expect(links.length).toBeGreaterThanOrEqual(2);
    for (const link of links) {
      expect(link).toHaveAttribute('href', WECOM_CONTACT_URL);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link.getAttribute('rel')).toContain('noopener');
    }
    expect(screen.getByRole('link', { name: '企业微信说明' })).toHaveAttribute(
      'href',
      '/wecom-sales-pitch',
    );
    expect(PAGE_META['/wecom-sales-pitch']?.title).toBe('企业微信说明 · 知伴健康');
  });
});
