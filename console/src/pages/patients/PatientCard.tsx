import {
  DatabaseOutlined,
  HeartOutlined,
  RobotOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Avatar, Card, Space, Tag, Tooltip, Typography } from 'antd';

import agentDefaultAvatar from '../../assets/agent-xiaozhi.png';
import { daysSince, formatRelative } from '../../utils/format.ts';
import {
  CONSENT_HINTS,
  CONSENT_LABELS,
  PATIENT_STATUS_LABELS,
  type Patient,
} from '../../mock/patients.ts';

const { Paragraph, Text } = Typography;

export interface PatientCardProps {
  patient: Patient;
  term: string;
  /** 机构配置的 Agent 名称；卡片上先亮身份，再亮患者 */
  agentName: string;
  agentAvatar: string | null;
  advisorName: string;
  /** 顾问是否在线；与 Agent 是否在岗是两件事 */
  advisorOnline: boolean;
  onOpen: () => void;
}

function agentPresence(patient: Patient): string {
  if (patient.status === 'archived') return '已归档';
  if (patient.status === 'paused') return '已暂停';
  return '在岗';
}

export function PatientCard({
  patient,
  term,
  agentName,
  agentAvatar,
  advisorName,
  advisorOnline,
  onOpen,
}: PatientCardProps) {
  const initial = patient.displayName.slice(0, 1);
  const presence = agentPresence(patient);
  const agentAvatarSrc = agentAvatar || agentDefaultAvatar;

  return (
    <Card hoverable className="patient-card" onClick={onOpen}>
      <div className="patient-card-head">
        <div className="patient-avatar-wrap">
          <Avatar
            size={48}
            src={patient.avatar || undefined}
            style={{ background: '#0f766e', fontSize: 18 }}
          >
            {initial}
          </Avatar>
          <Tooltip title={`${agentName} ${presence}`}>
            <span className="agent-avatar-badge" aria-label={`${agentName} ${presence}`}>
              <img src={agentAvatarSrc} alt={agentName} />
            </span>
          </Tooltip>
        </div>
        <div className="patient-card-title">
          <Text strong style={{ fontSize: 16 }} ellipsis>
            {patient.displayName}
          </Text>
          <Tooltip title={patient.lastAgentActionSummary ?? undefined}>
            <Text className="patient-agent-line" ellipsis>
              <RobotOutlined /> {agentName} · {presence}
              {patient.lastAgentActionAt
                ? ` · 最近行动 ${formatRelative(patient.lastAgentActionAt)}`
                : ''}
            </Text>
          </Tooltip>
          <Text type="secondary" className="patient-advisor-line" ellipsis>
            <span className={advisorOnline ? 'presence-dot online' : 'presence-dot'} />
            {patient.advisorId
              ? `顾问 ${advisorName} · ${advisorOnline ? '在线' : '离线'}`
              : '未分配顾问'}
          </Text>
        </div>
        {patient.consent === 'disagreed' ? (
          <Tooltip title={CONSENT_HINTS.disagreed}>
            <Tag bordered={false} color="red" className="tag-tight">
              {CONSENT_LABELS.disagreed}
            </Tag>
          </Tooltip>
        ) : null}
      </div>

      <Space size={[6, 6]} wrap style={{ marginTop: 14 }}>
        {patient.identityStatus === 'pending' ? (
          <Tooltip title="系统按群内发言推测患者，可能不是本人；打开详情确认身份">
            <Tag bordered={false} color="gold" className="tag-tight">
              身份待确认
            </Tag>
          </Tooltip>
        ) : null}
        {patient.tags.map((tag) => (
          <Tag key={tag} bordered={false}>
            {tag}
          </Tag>
        ))}
        <Tag bordered={false} color={patient.status === 'serving' ? 'processing' : 'default'}>
          {PATIENT_STATUS_LABELS[patient.status]}
        </Tag>
      </Space>

      <div className="patient-card-stats">
        <div>
          <HeartOutlined />
          <span>陪伴 {daysSince(patient.accompaniedSince)} 天</span>
        </div>
        <div>
          <DatabaseOutlined />
          <span>记忆 {patient.memoryCount} 条</span>
        </div>
        <div>
          <ThunderboltOutlined />
          <span>今日履职 {patient.todayActionCount ?? 0} 次</span>
        </div>
      </div>

      <Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
        最近互动：{formatRelative(patient.lastActiveAt)} · 点击查看 {term}的 Agent
      </Paragraph>
    </Card>
  );
}
