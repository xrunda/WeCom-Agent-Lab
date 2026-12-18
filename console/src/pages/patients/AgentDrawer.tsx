import { EditOutlined, FilePdfOutlined, SettingOutlined } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  DatePicker,
  Descriptions,
  Drawer,
  Dropdown,
  Input,
  Modal,
  Space,
  Spin,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { MenuProps } from 'antd';
import type { Dayjs } from 'dayjs';
import dayjs from 'dayjs';
import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '../../auth/AuthContext.tsx';
import {
  MOCK_EXPORT_NOTICE,
  exportPatientRecordsPdf,
  isMockOnly,
} from '../../mock/exports.ts';
import { isMockMode } from '../../mock/http.ts';
import { daysSince, formatDateTime } from '../../utils/format.ts';
import {
  CONSENT_HINTS,
  CONSENT_LABELS,
  getPatientDetail,
  PATIENT_STATUS_LABELS,
  removePatientFromAgent,
  type PatientDetail,
} from '../../mock/patients.ts';
import { ActionsTab } from './tabs/ActionsTab.tsx';
import { CarePlansTab } from './tabs/CarePlansTab.tsx';
import { DietTab } from './tabs/DietTab.tsx';
import { H5AccessTab } from './tabs/H5AccessTab.tsx';
import { H5PlanTab } from './tabs/H5PlanTab.tsx';
import { HealthProfileTab } from './tabs/HealthProfileTab.tsx';
import { MemoriesTab } from './tabs/MemoriesTab.tsx';
import { PatientIdentityModal } from './PatientIdentityModal.tsx';
import { ProfileTab } from './tabs/ProfileTab.tsx';
import { ServicePlanTab } from './tabs/ServicePlanTab.tsx';
import { TimelineTab } from './tabs/TimelineTab.tsx';

const { Text, Title } = Typography;

const DRAWER_TABS = new Set([
  'profile',
  'memories',
  'plans',
  'actions',
  'timeline',
  'diet',
  'health',
  'service-plan',
  'h5',
  'h5-plan',
]);

export interface AgentDrawerProps {
  patientId: string | null;
  term: string;
  /** 深链打开时定位到指定 Tab，例如团队关注的 ?tab=timeline */
  initialTab?: string;
  onClose: () => void;
  onChanged: () => void;
}

export function AgentDrawer({
  patientId,
  term,
  initialTab,
  onClose,
  onChanged,
}: AgentDrawerProps) {
  const activeTab = initialTab && DRAWER_TABS.has(initialTab) ? initialTab : 'profile';
  // 患者端方案审核能力与角色矩阵分开：默认无人，必须显式授予（契约 §6.3）
  const { can, session } = useAuth();
  // 患者端方案审核能力与角色矩阵分开：默认无人，必须显式授予（契约 §6.3）
  const canReview = (
    (session?.account as { h5Permissions?: string[] } | undefined)?.h5Permissions ?? []
  ).includes('h5.plan.review');
  const { message } = App.useApp();
  const [detail, setDetail] = useState<PatientDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportRange, setExportRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [exporting, setExporting] = useState(false);
  const [identityOpen, setIdentityOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeInput, setRemoveInput] = useState('');
  const [removing, setRemoving] = useState(false);

  useEffect(() => {
    if (!patientId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    getPatientDetail(patientId)
      .then((next) => {
        if (!cancelled) setDetail(next);
      })
      .catch((error: unknown) => {
        if (!cancelled) message.error(error instanceof Error ? error.message : '加载失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [patientId, refreshKey, message]);

  const reload = useCallback(() => {
    setRefreshKey((value) => value + 1);
    onChanged();
  }, [onChanged]);

  const patient = detail?.patient;

  const openExport = useCallback(() => {
    setExportRange([dayjs().subtract(29, 'day').startOf('day'), dayjs().endOf('day')]);
    setExportOpen(true);
  }, []);

  const submitExport = useCallback(async () => {
    if (!patient) return;
    if (!exportRange) {
      message.warning('请选择时间范围');
      return;
    }
    const from = exportRange[0].startOf('day').valueOf();
    const to = exportRange[1].endOf('day').valueOf();
    if (from >= to) {
      message.warning('开始日期必须早于结束日期');
      return;
    }
    setExporting(true);
    try {
      await exportPatientRecordsPdf(patient.id, { from, to });
      message.success('已开始下载服务记录 PDF');
      setExportOpen(false);
    } catch (error) {
      if (isMockOnly(error)) message.info(MOCK_EXPORT_NOTICE);
      else message.error(error instanceof Error ? error.message : '导出失败');
    } finally {
      setExporting(false);
    }
  }, [exportRange, message, patient]);

  const openRemove = useCallback(() => {
    setRemoveInput('');
    setRemoveOpen(true);
  }, []);

  const expectedName = patient?.displayName.trim() ?? '';
  const removeMatches = removeInput.trim() !== '' && removeInput.trim() === expectedName;

  const submitRemove = useCallback(async () => {
    if (!patient) return;
    if (removeInput.trim() !== patient.displayName.trim()) {
      message.warning('输入的名字与客户名不一致');
      return;
    }
    setRemoving(true);
    try {
      await removePatientFromAgent(patient.id);
      message.success('已从客户 Agent 移除，历史记录保留');
      setRemoveOpen(false);
      onClose();
      onChanged();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '移除失败');
    } finally {
      setRemoving(false);
    }
  }, [message, onChanged, onClose, patient, removeInput]);

  const actionItems: MenuProps['items'] = [
    ...(can('export')
      ? [{ key: 'export', label: '导出服务记录', icon: <FilePdfOutlined /> }]
      : []),
    ...(can('export') && can('patient.write') ? [{ type: 'divider' as const }] : []),
    ...(can('patient.write')
      ? [{ key: 'remove', label: '从客户 Agent 移除', danger: true }]
      : []),
  ];

  return (
    <>
    <Drawer
      open={Boolean(patientId)}
      onClose={onClose}
      width={920}
      destroyOnHidden
      className="patient-agent-drawer"
      extra={
        patient && actionItems.length > 0 ? (
          <Dropdown
            trigger={['click']}
            menu={{
              items: actionItems,
              onClick: ({ key }) => {
                if (key === 'export') openExport();
                if (key === 'remove') openRemove();
              },
            }}
          >
            <Button icon={<SettingOutlined />} aria-label="更多操作">
              操作
            </Button>
          </Dropdown>
        ) : undefined
      }
      title={
        patient ? (
          <Space size={10} wrap>
            <Title level={5} style={{ margin: 0 }}>
              {patient.displayName}
            </Title>
            <Tag bordered={false} color={patient.status === 'serving' ? 'processing' : 'default'}>
              {PATIENT_STATUS_LABELS[patient.status]}
            </Tag>
            {patient.consent === 'disagreed' ? (
              <Tooltip title={CONSENT_HINTS.disagreed}>
                <Tag bordered={false} color="red">
                  {CONSENT_LABELS.disagreed}
                </Tag>
              </Tooltip>
            ) : null}
            <Text type="secondary" style={{ fontSize: 14 }}>
              陪伴 {daysSince(patient.accompaniedSince)} 天 · 记忆 {patient.memoryCount} 条 ·
              待执行 {patient.pendingPlanCount} 个
            </Text>
          </Space>
        ) : (
          `${term} Agent`
        )
      }
    >
      {loading || !detail ? (
        <div style={{ padding: '80px 0', textAlign: 'center' }}>
          <Spin tip={`正在加载${term}的 Agent…`} />
        </div>
      ) : (
        <>
          {detail.patient.identityStatus === 'pending' ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message={`该 Agent 的${term}身份待确认`}
              description={`系统按群内发言推测${term}为「${detail.patient.displayName}」，可能不是本人。请核对后确认${term}身份。`}
              action={
                can('patient.write') ? (
                  <Button size="small" type="primary" onClick={() => setIdentityOpen(true)}>
                    确认{term}身份
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="agent-identity-line">
              <Text type="secondary" style={{ fontSize: 14 }}>
                该 Agent 对应{term}：<Text strong>{detail.patient.displayName}</Text>
                {detail.patient.nickname && detail.patient.nickname !== detail.patient.displayName
                  ? `（群昵称 ${detail.patient.nickname}）`
                  : ''}
                （顾问已确认）
              </Text>
              {can('patient.write') ? (
                <Button size="small" icon={<EditOutlined />} onClick={() => setIdentityOpen(true)}>
                  修改{term}
                </Button>
              ) : null}
            </div>
          )}

          <Descriptions
            size="small"
            column={3}
            style={{ marginBottom: 8 }}
            items={[
              {
                key: 'advisor',
                label: '主责顾问',
                children: detail.advisor
                  ? `${detail.advisor.name}${detail.advisor.online ? '（在线）' : ''}`
                  : '未分配',
              },
              {
                key: 'groups',
                label: '服务群',
                children:
                  detail.groups.length > 0
                    ? detail.groups.map((group) => group.name).join('、')
                    : '未绑定',
              },
              {
                key: 'lastActive',
                label: '最近互动',
                children: formatDateTime(detail.patient.lastActiveAt),
              },
            ]}
          />

          <Tabs
            key={`${detail.patient.id}:${activeTab}`}
            defaultActiveKey={activeTab}
            items={[
              {
                key: 'profile',
                label: '基本信息',
                children: (
                  <ProfileTab
                    detail={detail}
                    term={term}
                    canWrite={can('patient.write')}
                    onSaved={reload}
                  />
                ),
              },
              {
                key: 'memories',
                label: '记忆',
                children: (
                  <MemoriesTab patientId={detail.patient.id} canWrite={can('patient.write')} onChanged={reload} />
                ),
              },
              {
                key: 'plans',
                label: '主动计划',
                children: (
                  <CarePlansTab patientId={detail.patient.id} canWrite={can('patient.write')} onChanged={reload} />
                ),
              },
              {
                key: 'actions',
                label: '办事记录',
                children: <ActionsTab patientId={detail.patient.id} />,
              },
              {
                key: 'timeline',
                label: '对话时间线',
                children: <TimelineTab patientId={detail.patient.id} />,
              },
              {
                key: 'diet',
                label: '饮食记录',
                children: <DietTab patientId={detail.patient.id} />,
              },
              {
                key: 'health',
                label: '慢病管理',
                children: (
                  <HealthProfileTab
                    patientId={detail.patient.id}
                    term={term}
                    canWrite={can('patient.write')}
                  />
                ),
              },
              {
                key: 'service-plan',
                label: '服务计划',
                children: <ServicePlanTab patientId={detail.patient.id} term={term} />,
              },
              {
                key: 'h5-plan',
                label: '健康方案',
                children: <H5PlanTab patientId={detail.patient.id} canReview={canReview} />,
              },
              {
                key: 'h5',
                label: '患者端 H5',
                children: (
                  <H5AccessTab patientId={detail.patient.id} canWrite={can('patient.write')} />
                ),
              },
            ]}
          />
        </>
      )}
    </Drawer>

    <Modal
      open={exportOpen}
      title="导出服务记录 PDF"
      okText="导出"
      cancelText="取消"
      confirmLoading={exporting}
      onOk={() => void submitExport()}
      onCancel={() => setExportOpen(false)}
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <span>选择时间范围（默认最近 30 天）；导出的记录包含草稿正文、核验结果与操作人。</span>
        <DatePicker.RangePicker
          allowClear={false}
          value={exportRange}
          onChange={(value) => {
            if (value?.[0] && value[1]) setExportRange([value[0], value[1]]);
          }}
        />
        {isMockMode ? (
          <Alert type="info" showIcon message="演示模式不生成 PDF" description={MOCK_EXPORT_NOTICE} />
        ) : null}
      </Space>
    </Modal>

    <Modal
      open={removeOpen}
      title={`把「${patient?.displayName ?? ''}」移出客户 Agent？`}
      okText="移出客户 Agent"
      cancelText="保留"
      okButtonProps={{ danger: true, disabled: !removeMatches }}
      confirmLoading={removing}
      onOk={() => void submitRemove()}
      onCancel={() => {
        if (!removing) setRemoveOpen(false);
      }}
      destroyOnHidden
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Alert
          type="warning"
          showIcon
          message="移出后不再为他生成草稿；微信好友关系不变，之后可在「微信客户」重新设为客户。历史记录保留。"
        />
        <Text>
          为防止误操作，请输入客户名「<Text strong>{patient?.displayName}</Text>」确认：
        </Text>
        <Input
          value={removeInput}
          onChange={(event) => setRemoveInput(event.target.value)}
          placeholder="输入客户名"
          autoFocus
          aria-label="输入客户名确认移除"
          onPressEnter={() => {
            if (removeMatches && !removing) void submitRemove();
          }}
        />
        {removeInput.trim() !== '' && !removeMatches ? (
          <Text type="danger">输入的名字与客户名不一致</Text>
        ) : null}
      </Space>
    </Modal>

    {detail ? (
      <PatientIdentityModal
        open={identityOpen}
        detail={detail}
        term={term}
        onClose={() => setIdentityOpen(false)}
        onSaved={reload}
      />
    ) : null}
    </>
  );
}
