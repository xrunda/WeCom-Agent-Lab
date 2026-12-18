/**
 * 微信客户：当前登录企微账号名下的个人微信客户（外部联系人）。
 * 勾选后「设为客户」= 在患者域建档并建合成单聊通道，立即出现在客户 Agent；
 * 之后的**新**单聊消息会进 Agent 生成草稿（历史消息不回放）。
 */
import { ReloadOutlined, UserAddOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import {
  Alert,
  App,
  Avatar,
  Button,
  Input,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { TableProps } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useAuth } from '../../auth/AuthContext.tsx';
import {
  convertExternalContacts,
  listExternalContacts,
  type ExternalContact,
} from '../../mock/external-contacts.ts';

const { Text } = Typography;

function tailOf(id: string): string {
  return id.length > 6 ? `尾号 ${id.slice(-6)}` : id;
}

function displayNameOf(contact: ExternalContact): string {
  return contact.remark?.trim() || contact.name?.trim() || `外部联系人 ${tailOf(contact.externalUserId)}`;
}

export default function ExternalContactsPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const canWrite = can('patient.write');

  const [items, setItems] = useState<ExternalContact[]>([]);
  const [advisorId, setAdvisorId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [converting, setConverting] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    listExternalContacts()
      .then((result) => {
        setItems(result.items);
        setAdvisorId(result.advisorId);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : '加载失败');
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const convert = async (ids: string[]) => {
    if (ids.length === 0) return;
    setConverting(true);
    try {
      const result = await convertExternalContacts(ids);
      const created = result.converted.filter((item) => item.created).length;
      const reused = result.converted.length - created;
      if (result.converted.length > 0) {
        const parts = [
          created > 0 ? `新设为客户 ${created} 位` : '',
          reused > 0 ? `${reused} 位已是客户` : '',
        ].filter(Boolean);
        message.success(`${parts.join('，')}，已出现在客户 Agent`);
      }
      if (result.skipped.length > 0) {
        message.warning(`${result.skipped.length} 位未能转换（可能不在当前账号的客户列表里）`);
      }
      setSelectedKeys([]);
      load();
    } catch (err: unknown) {
      message.error(err instanceof Error ? err.message : '设为客户失败');
    } finally {
      setConverting(false);
    }
  };

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return items;
    return items.filter(
      (item) =>
        (item.remark ?? '').toLowerCase().includes(keyword) ||
        (item.name ?? '').toLowerCase().includes(keyword) ||
        item.externalUserId.toLowerCase().includes(keyword),
    );
  }, [items, query]);

  const columns: TableProps<ExternalContact>['columns'] = [
    {
      title: '微信客户',
      dataIndex: 'name',
      render: (_value, record) => {
        const title = displayNameOf(record);
        return (
          <Space size={10}>
            <Avatar src={record.avatar ?? undefined}>{title.slice(0, 1)}</Avatar>
            <Space direction="vertical" size={0}>
              <Text strong>{title}</Text>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {tailOf(record.externalUserId)}
              </Text>
            </Space>
          </Space>
        );
      },
    },
    {
      title: '备注',
      dataIndex: 'remark',
      render: (value: string | null, record) =>
        value && value !== displayNameOf(record) ? (
          value
        ) : record.name ? (
          <Text type="secondary">{record.name}</Text>
        ) : (
          '—'
        ),
    },
    {
      title: '状态',
      dataIndex: 'converted',
      width: 180,
      render: (converted: boolean, record) =>
        converted ? (
          <Space size={6} wrap>
            <Tag color="green">已是客户</Tag>
            {record.patientName ? (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {record.patientName}
              </Text>
            ) : null}
          </Space>
        ) : (
          <Tag>未转化</Tag>
        ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 110,
      render: (_value, record) =>
        record.converted ? (
          <Text type="secondary">已建档</Text>
        ) : (
          <Button
            type="link"
            size="small"
            disabled={!canWrite || !advisorId || converting}
            onClick={() => void convert([record.externalUserId])}
          >
            设为客户
          </Button>
        ),
    },
  ];

  return (
    <PageContainer
      header={{
        title: '微信客户',
        subTitle:
          '当前登录企微账号名下的个人微信客户。设为客户后会出现在客户 Agent；之后的单聊新消息会生成草稿，由顾问确认后发送。',
      }}
    >
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {error ? (
          <Alert
            type="error"
            showIcon
            message={error}
            action={
              <Button size="small" onClick={load}>
                重试
              </Button>
            }
          />
        ) : null}
        {!advisorId && !loading && !error ? (
          <Alert
            type="warning"
            showIcon
            message="当前账号未登记为顾问"
            description="当前企微账号在患者域里没有对应的顾问档案，暂时不能把微信客户设为客户；请管理员在「顾问」页确认企微账号与顾问的对应关系。"
          />
        ) : null}

        <Space wrap size={12} style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={12}>
            <Input.Search
              allowClear
              placeholder="搜索微信昵称、备注"
              style={{ width: 260 }}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Button icon={<ReloadOutlined />} loading={loading} onClick={load}>
              刷新
            </Button>
          </Space>
          <Space size={12}>
            <Text type="secondary">共 {filtered.length} 位微信客户</Text>
            <Button
              type="primary"
              icon={<UserAddOutlined />}
              disabled={selectedKeys.length === 0 || !canWrite || !advisorId || converting}
              loading={converting}
              onClick={() => void convert(selectedKeys)}
            >
              设为客户{selectedKeys.length > 0 ? `（${selectedKeys.length}）` : ''}
            </Button>
          </Space>
        </Space>

        <Table<ExternalContact>
          rowKey="externalUserId"
          size="middle"
          loading={loading}
          columns={columns}
          dataSource={filtered}
          rowSelection={{
            selectedRowKeys: selectedKeys,
            onChange: (keys) => setSelectedKeys(keys.map(String)),
            getCheckboxProps: (record) => ({
              disabled: record.converted || !canWrite || !advisorId,
            }),
          }}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
        />
      </Space>
    </PageContainer>
  );
}
