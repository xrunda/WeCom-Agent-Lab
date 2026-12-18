import { EditOutlined, ReloadOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import {
  Alert,
  App,
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { TableProps } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useAuth, useTerm } from '../../auth/AuthContext.tsx';
import { FieldHint } from '../../components/FieldHint.tsx';
import { listAdvisors, type Advisor } from '../../mock/advisors.ts';
import {
  listGroupMembers,
  listPatients,
  type Patient,
  type PatientGroupMember,
} from '../../mock/patients.ts';
import {
  bindGroupMember,
  bindPatient,
  discoverGroupsNow,
  GROUP_STATUS_COLORS,
  GROUP_STATUS_LABELS,
  listGroups,
  updateGroup,
  type Group,
  type GroupStatus,
} from '../../mock/groups.ts';
import { formatDateTime, formatRelative } from '../../utils/format.ts';
import './groups.css';

const { Text } = Typography;

interface EditForm {
  name: string;
  advisorId?: string;
  bindMode: 'none' | 'member' | 'existing' | 'new';
  memberId?: string;
  patientId?: string;
  newPatientName?: string;
  newPatientTags?: string[];
}

const STATUS_OPTIONS = (Object.keys(GROUP_STATUS_LABELS) as GroupStatus[]).map((status) => ({
  label: GROUP_STATUS_LABELS[status],
  value: status,
}));

const CONSENT_LABELS = {
  agreed: '已同意',
  unknown: '同意待确认',
  disagreed: '已拒绝',
} as const;

/** 只有外部成员才能作为服务对象；员工账号不能建患者。 */
function externalMembers(members: PatientGroupMember[]): PatientGroupMember[] {
  return members.filter((member) => member.isExternal && member.externalUserId);
}

function memberOption(member: PatientGroupMember) {
  const tail = member.externalUserIdTail ? `（尾号 ${member.externalUserIdTail}）` : '';
  return {
    label: `${member.displayName}${tail} · ${CONSENT_LABELS[member.consent]}`,
    value: member.id,
  };
}

/** 「负责顾问」这一栏填的是机构自己的员工，不是客户；给新手一句常驻提示 + 问号补充 */
function AdvisorLabel() {
  return (
    <Space size={4} wrap>
      <span>负责顾问</span>
      <Text type="secondary" style={{ fontSize: 12, fontWeight: 'normal' }}>
        （群内企微用户）
      </Text>
      <FieldHint
        label="负责顾问说明"
        text="负责顾问是你们机构自己的员工，需要在客户群里，并且已开通会话存档席位。客户本人不会出现在这里。"
      />
    </Space>
  );
}

const BIND_MODE_HINT =
  '从群成员选：直接绑定本群里的客户；选择已有：复用系统里已建档的客户；新建：给新客户建档。暂不绑定不会生成草稿。';

export default function GroupsPage() {
  const term = useTerm();
  const { can } = useAuth();
  const { message } = App.useApp();
  // 群写操作按 patient.write 授权（docs/P1-api.md §7），与后端权限名保持一致。
  const canWrite = can('patient.write');

  const [groups, setGroups] = useState<Group[]>([]);
  const [advisors, setAdvisors] = useState<Advisor[]>([]);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [pending, setPending] = useState(0);
  const [loading, setLoading] = useState(true);
  const [keyword, setKeyword] = useState('');
  const [status, setStatus] = useState<GroupStatus | undefined>();
  const [editing, setEditing] = useState<Group | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [starting, setStarting] = useState<Group | null>(null);
  const [serviceSaving, setServiceSaving] = useState(false);
  const [startMembers, setStartMembers] = useState<PatientGroupMember[]>([]);
  const [startMembersLoading, setStartMembersLoading] = useState(false);
  const [editMembers, setEditMembers] = useState<PatientGroupMember[]>([]);
  const [form] = Form.useForm<EditForm>();
  const [serviceForm] = Form.useForm<{ advisorId: string; memberId?: string }>();

  const refresh = useCallback(() => {
    setRefreshKey((value) => value + 1);
  }, []);

  const scanNow = async () => {
    setScanning(true);
    try {
      const result = await discoverGroupsNow();
      message.success(
        result.added > 0
          ? `已扫描客户群：新增 ${result.added} 个待确认群`
          : `已扫描客户群：共列出 ${result.listed} 个，暂无新群`,
      );
      refresh();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '扫描失败');
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([
      listGroups({ q: keyword, status }),
      listAdvisors(),
      listPatients({ pageSize: 100 }),
      // 待确认群数走真实接口统计，避免 mock 模块的 fixture 数量混进真实模式
      listGroups({ status: 'pending', pageSize: 1 }),
    ])
      .then(([groupPage, advisorList, patientPage, pendingPage]) => {
        if (cancelled) return;
        setGroups(groupPage.items);
        setAdvisors(advisorList);
        setPatients(patientPage.items);
        setPending(pendingPage.total);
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
  }, [keyword, status, refreshKey, message]);

  const patientName = useMemo(
    () => new Map(patients.map((item) => [item.id, item.displayName])),
    [patients],
  );
  const advisorName = useMemo(
    () => new Map(advisors.map((item) => [item.id, item.name])),
    [advisors],
  );

  const loadMembers = useCallback(
    async (groupId: string) => externalMembers(await listGroupMembers(groupId)),
    [],
  );

  const changeStatus = async (group: Group, next: GroupStatus) => {
    // 进入「服务中」必须指定顾问和服务对象，统一走开始服务弹窗
    if (next === 'serving') {
      openStart(group);
      return;
    }
    try {
      await updateGroup(group.id, { status: next });
      message.success(`「${group.name}」已切换为${GROUP_STATUS_LABELS[next]}`);
      refresh();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '状态更新失败');
    }
  };

  const openStart = (group: Group) => {
    setStarting(group);
    setStartMembers([]);
    serviceForm.setFieldsValue({ advisorId: group.advisorId ?? undefined, memberId: undefined });
    // 已绑定服务对象的群（例如重新开始服务）不需要再选成员
    if (group.patientIds.length > 0) return;
    setStartMembersLoading(true);
    loadMembers(group.id)
      .then(setStartMembers)
      .catch((error: unknown) => {
        message.error(error instanceof Error ? error.message : '群成员加载失败');
      })
      .finally(() => setStartMembersLoading(false));
  };

  const submitStart = async () => {
    if (!starting) return;
    const values = await serviceForm.validateFields();
    setServiceSaving(true);
    try {
      // 先绑定服务对象：绑定失败就不进入服务中，避免出现没有 Agent 的服务群
      if (starting.patientIds.length === 0 && values.memberId) {
        await bindGroupMember(starting.id, values.memberId);
      }
      await updateGroup(starting.id, { status: 'serving', advisorId: values.advisorId });
      message.success(`「${starting.name}」已开始服务，新消息会生成草稿`);
      setStarting(null);
      refresh();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '开始服务失败');
    } finally {
      setServiceSaving(false);
    }
  };

  const stopService = async (group: Group, reason: 'stop' | 'ignore') => {
    try {
      await updateGroup(group.id, { status: 'disabled' });
      message.success(
        reason === 'ignore'
          ? `已忽略「${group.name}」，不会再作为待确认群出现`
          : `「${group.name}」已移出服务，不再拉取该群消息`,
      );
      refresh();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '操作失败');
    }
  };

  const openEdit = (group: Group) => {
    setEditing(group);
    setEditMembers([]);
    form.setFieldsValue({
      name: group.name,
      advisorId: group.advisorId ?? undefined,
      bindMode: 'none',
      memberId: undefined,
      patientId: undefined,
      newPatientName: undefined,
      newPatientTags: [],
    });
    loadMembers(group.id)
      .then(setEditMembers)
      .catch(() => {
        // 成员列表只服务于「从群成员选」，加载失败时仍可用已有患者/新建
        setEditMembers([]);
      });
  };

  const submitEdit = async () => {
    if (!editing) return;
    const values = await form.validateFields();
    setSaving(true);
    try {
      await updateGroup(editing.id, {
        name: values.name,
        advisorId: values.advisorId ?? null,
      });
      if (values.bindMode === 'member' && values.memberId) {
        await bindGroupMember(editing.id, values.memberId);
      } else if (values.bindMode === 'existing' && values.patientId) {
        await bindPatient(editing.id, { patientId: values.patientId });
      } else if (values.bindMode === 'new' && values.newPatientName) {
        await bindPatient(editing.id, {
          newPatient: {
            displayName: values.newPatientName,
            tags: values.newPatientTags ?? [],
            consent: 'unknown',
          },
        });
      }
      message.success('群设置已保存');
      setEditing(null);
      refresh();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const bindablePatients = editing
    ? patients.filter((item) => !editing.patientIds.includes(item.id))
    : [];

  // 新群必须选服务对象；已绑定过的群沿用原绑定
  const needsStartMember = Boolean(starting && starting.patientIds.length === 0);
  const startBlocked = needsStartMember && !startMembersLoading && startMembers.length === 0;
  const boundNames = starting
    ? starting.patientIds.map((id) => patientName.get(id) ?? id).join('、')
    : '';

  const columns: TableProps<Group>['columns'] = [
    {
      title: '群名',
      dataIndex: 'name',
      render: (value: string, group) => (
        <Space size={6} wrap>
          <Text strong={group.status === 'pending'}>{value}</Text>
          {group.nameSource === 'roomid' ? <Tag bordered={false}>未命名</Tag> : null}
        </Space>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 150,
      render: (value: GroupStatus, group) =>
        canWrite ? (
          <Select
            size="small"
            value={value}
            style={{ width: 120 }}
            options={STATUS_OPTIONS}
            onChange={(next) => void changeStatus(group, next)}
          />
        ) : (
          <Tag bordered={false} color={GROUP_STATUS_COLORS[value]}>
            {GROUP_STATUS_LABELS[value]}
          </Tag>
        ),
    },
    {
      title: `绑定${term}`,
      dataIndex: 'patientIds',
      width: 170,
      render: (value: string[]) =>
        value.length > 0 ? (
          <Space size={4} wrap>
            {value.map((id) => (
              <Tag key={id} bordered={false}>
                {patientName.get(id) ?? id}
              </Tag>
            ))}
          </Space>
        ) : (
          <Text type="secondary">未绑定</Text>
        ),
    },
    {
      title: '顾问',
      dataIndex: 'advisorId',
      width: 110,
      render: (value: string | null) =>
        value ? (advisorName.get(value) ?? value) : <Text type="secondary">未分配</Text>,
    },
    {
      title: '外部成员',
      dataIndex: 'externalMemberCount',
      width: 170,
      render: (value: number, group) => (
        <Tooltip title="外部成员数 / 群成员总数。同意 = 已确认同意会话存档的客户；待确认 = 尚未同步到同意状态的客户。不同意的客户消息不会进入会话存档，也无法生成草稿。">
          <Space size={4} wrap>
            <Text>
              {value}/{group.memberCount}
            </Text>
            {group.consent.agreed > 0 ? (
              <Tag bordered={false} color="green">
                同意 {group.consent.agreed}
              </Tag>
            ) : (
              <Tag bordered={false} color="gold">
                待确认 {group.consent.unknown + group.consent.disagreed}
              </Tag>
            )}
          </Space>
        </Tooltip>
      ),
    },
    {
      title: '最近活跃',
      dataIndex: 'lastActiveAt',
      width: 150,
      render: (value: number | null) => (
        <Text type="secondary" title={formatDateTime(value)}>
          {formatRelative(value)}
        </Text>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 220,
      render: (_, group) => (
        <Space size={0} wrap>
          {group.status !== 'serving' && group.status !== 'collect_only' ? (
            <Button
              type="link"
              size="small"
              disabled={!canWrite}
              onClick={() => openStart(group)}
            >
              开始服务
            </Button>
          ) : (
            <Popconfirm
              title={`移出「${group.name}」？`}
              description="移出后不再拉取该群消息，也不会生成草稿。"
              okText="移出"
              cancelText="取消"
              disabled={!canWrite}
              onConfirm={() => void stopService(group, 'stop')}
            >
              <Button type="link" size="small" danger disabled={!canWrite}>
                移出服务
              </Button>
            </Popconfirm>
          )}
          {group.status === 'pending' ? (
            <Popconfirm
              title={`忽略「${group.name}」？`}
              description="忽略后不再作为待确认群出现，后续也不会自动重新发现。"
              okText="忽略"
              cancelText="取消"
              disabled={!canWrite}
              onConfirm={() => void stopService(group, 'ignore')}
            >
              <Button type="link" size="small" disabled={!canWrite}>
                忽略
              </Button>
            </Popconfirm>
          ) : null}
          <Button
            type="link"
            size="small"
            icon={<EditOutlined />}
            disabled={!canWrite}
            onClick={() => openEdit(group)}
          >
            编辑
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <PageContainer
      header={{
        title: '服务群',
        subTitle:
          '企业创建的客户群会自动出现在待确认；只有「服务中」的群会生成草稿。开始服务时指定负责顾问和服务对象。',
      }}
    >
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {pending > 0 ? (
          <Alert
            type="warning"
            showIcon
            message={`有 ${pending} 个待确认群`}
            description="自动发现的客户群默认待确认。点「开始服务」选择顾问和服务对象后，只有「服务中」的群会触发 Agent。"
            action={
              <Button size="small" onClick={() => setStatus('pending')}>
                只看待确认
              </Button>
            }
          />
        ) : null}

        <Space wrap size={12} style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={12}>
            <Input.Search
              allowClear
              placeholder="搜索群名"
              style={{ width: 240 }}
              onSearch={(value) => setKeyword(value.trim())}
              onChange={(event) => {
                if (!event.target.value) setKeyword('');
              }}
            />
            <Select
              allowClear
              placeholder="按状态筛选"
              style={{ width: 160 }}
              value={status}
              options={STATUS_OPTIONS}
              onChange={setStatus}
            />
          </Space>
          <Space size={12}>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={scanning}
              disabled={!canWrite}
              onClick={() => void scanNow()}
            >
              立即扫描客户群
            </Button>
            <Text type="secondary">共 {groups.length} 个群</Text>
          </Space>
        </Space>

        <Table<Group>
          rowKey="id"
          size="middle"
          loading={loading}
          columns={columns}
          dataSource={groups}
          rowClassName={(group) => (group.status === 'pending' ? 'group-row-pending' : '')}
          pagination={{ pageSize: 10, hideOnSinglePage: true }}
          scroll={{ x: 980 }}
        />
      </Space>

      <Modal
        title={starting ? `开始服务「${starting.name}」` : '开始服务'}
        open={Boolean(starting)}
        onCancel={() => setStarting(null)}
        onOk={() => void submitStart()}
        okText="开始服务"
        cancelText="取消"
        confirmLoading={serviceSaving}
        okButtonProps={{ disabled: startBlocked }}
        destroyOnHidden
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="开始后只处理新消息"
            description="历史消息不会补处理；客户在群里的下一条消息才会进入 Agent 回合。"
          />
          <Form form={serviceForm} layout="vertical" requiredMark={false}>
            <Form.Item
              label={<AdvisorLabel />}
              name="advisorId"
              rules={[{ required: true, message: '请选择负责顾问' }]}
            >
              <Select
                placeholder="选择顾问"
                options={advisors
                  .filter((item) => item.status !== 'left')
                  .map((item) => ({ label: item.name, value: item.id }))}
              />
            </Form.Item>
            {needsStartMember ? (
              <Form.Item
                label="服务对象"
                name="memberId"
                extra="从群成员中选一位客户；绑定后该客户的 Agent 会立即出现在客户 Agent 列表。"
                rules={[{ required: true, message: '请选择服务对象' }]}
              >
                <Select
                  showSearch
                  optionFilterProp="label"
                  loading={startMembersLoading}
                  placeholder="选择群里的外部成员"
                  options={startMembers.map(memberOption)}
                  notFoundContent={
                    startMembersLoading ? '加载中…' : '该群还没有可识别的外部成员'
                  }
                />
              </Form.Item>
            ) : (
              <Alert
                type="success"
                showIcon
                message="服务对象已指定"
                description={boundNames || '该群已绑定服务对象'}
              />
            )}
          </Form>
          {startBlocked ? (
            <Alert
              type="warning"
              showIcon
              message="暂时无法开始服务"
              description="这个群还没有同步到外部成员。等群里有人发言、或稍后自动同步完成后重试。"
            />
          ) : null}
        </Space>
      </Modal>

      <Modal
        title={editing ? `编辑「${editing.name}」` : '编辑群'}
        open={Boolean(editing)}
        onCancel={() => setEditing(null)}
        onOk={() => void submitEdit()}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" requiredMark={false}>
          <Form.Item label="群名" name="name" rules={[{ required: true, message: '请填写群名' }]}>
            <Input maxLength={40} />
          </Form.Item>
          <Form.Item label={<AdvisorLabel />} name="advisorId">
            <Select
              allowClear
              placeholder="选择顾问"
              options={advisors
                .filter((item) => item.status !== 'left')
                .map((item) => ({ label: item.name, value: item.id }))}
            />
          </Form.Item>
          <Form.Item label={`服务${term}对象`} name="bindMode" extra={BIND_MODE_HINT}>
            <Radio.Group
              optionType="button"
              options={[
                { label: '暂不绑定', value: 'none' },
                { label: '从群成员选', value: 'member' },
                { label: '选择已有', value: 'existing' },
                { label: '新建', value: 'new' },
              ]}
            />
          </Form.Item>
          <Form.Item noStyle shouldUpdate>
            {({ getFieldValue }) => {
              const mode = getFieldValue('bindMode') as EditForm['bindMode'];
              if (mode === 'member') {
                return (
                  <Form.Item
                    label="群里的服务对象"
                    name="memberId"
                    extra="同一位客户已有 Agent 时直接复用，不会重复建。"
                    rules={[{ required: true, message: '请选择群成员' }]}
                  >
                    <Select
                      showSearch
                      optionFilterProp="label"
                      placeholder="选择群里的外部成员"
                      options={editMembers.map(memberOption)}
                      notFoundContent="该群还没有可识别的外部成员"
                    />
                  </Form.Item>
                );
              }
              if (mode === 'existing') {
                return (
                  <Form.Item
                    label={`选择${term}`}
                    name="patientId"
                    rules={[{ required: true, message: '请选择患者' }]}
                  >
                    <Select
                      showSearch
                      optionFilterProp="label"
                      placeholder="选择未绑定到该群的患者"
                      options={bindablePatients.map((item) => ({
                        label: item.displayName,
                        value: item.id,
                      }))}
                    />
                  </Form.Item>
                );
              }
              if (mode === 'new') {
                return (
                  <>
                    <Form.Item
                      label={`新建${term}备注名`}
                      name="newPatientName"
                      rules={[{ required: true, message: '请填写备注名' }]}
                    >
                      <Input maxLength={30} placeholder="例如：周先生" />
                    </Form.Item>
                    <Form.Item label="标签" name="newPatientTags">
                      <Select mode="tags" placeholder="输入标签后回车" />
                    </Form.Item>
                  </>
                );
              }
              return null;
            }}
          </Form.Item>
        </Form>
      </Modal>
    </PageContainer>
  );
}
