import { Icon } from '../components/Icons';
import { usePageMeta } from '../components/usePageMeta';
import { WECOM_CONTACT_URL } from '../site';
import './wecom-pitch.css';

const FOUR_REASONS = [
  {
    title: '没有官方接口，AI 接不进来',
    text: '个人微信没有面向企业的官方消息接口，Agent 不能合法、稳定地接收客户消息，也没办法把 AI 草稿、待回复提醒、服务记录写回去。很多“个人微信机器人”本质是外挂或协议模拟，不稳定，也有封号风险。',
  },
  {
    title: '服务过程不可审计、不可追责',
    text: '健康管理涉及饮食、用药、复诊这类高风险沟通。个人微信里出了问题，记录不完整；企业微信有会话存档、权限和审计的基础，才能做“AI 先出草稿，顾问确认后再发”的人在环流程。',
  },
  {
    title: '客户资产属于顾问个人，不属于机构',
    text: '个人微信好友是顾问自己的。顾问离职、手机丢了、账号被封，客户和聊天记录就走了；企业微信的客户联系人、客户群和服务记录属于机构，可以做交接和权限管理。对健康管理机构来说，这是资产归属问题。',
  },
  {
    title: '团队协作和规模化做不到',
    text: '一个顾问可以用个人微信服务几十个熟客；但多个顾问、多个服务群、待回复提醒、患者档案、群内草稿、主管巡检，个人微信撑不起来。企业微信是微信生态里的官方企业入口，客户不用装新 App，顾问却能在一个工作台里完成服务。',
  },
];

const ROLE_SCRIPTS = [
  {
    role: '对机构负责人',
    lead: '您上的不是企业微信，是三样东西',
    points: [
      '客户资产归机构；',
      '健康服务过程可留存、可审计；',
      'AI Agent 有合法、稳定的入口。',
    ],
    quote:
      '不建议一上来全员一刀切。我们先选一个小组、一个新客群或愿意配合的老客做 2–4 周试点：看客户添加率、回复时效、草稿采纳率、服务记录完整度，以及做一次顾问交接演练。试点跑通再扩，风险小得多。',
  },
  {
    role: '对顾问',
    lead: '不是让你放弃个人微信，也不用管两个手机',
    points: [
      '客户加的是机构的企业微信，但在客户那边还是个人微信里和你聊；',
      '工作台会帮你查患者档案、看历史、整理待回复、起草回复，你确认后再发；',
      '换班/休假也有人接得上，不用所有事都压在你一个人手机上。',
    ],
    quote:
      '个人微信你还能保留做人情和转介绍；正式服务、群服务、健康档案放到企业微信里。你的客户关系还在，只是有了机构级的档案、提醒和交接。',
  },
  {
    role: '对终端客户 / 患者',
    lead: '您不用下载任何新软件，还是在这个微信里跟我聊',
    points: [
      '我们机构升级了服务档案，您加一下这个企业微信；',
      '饮食记录、复诊提醒、我给您的回复都归到您的专属档案里，换手机、换顾问也不会丢；',
      '这不是陌生号，是我们机构的企业微信联系人，您直接在微信里加我就行。',
    ],
    quote:
      '“阿姨，您不用下载任何新 App，还是在这个微信里和我聊。加一下机构的企业微信，以后服务记录都在您的专属档案里，不怕丢。”',
  },
];

const OBJECTIONS = [
  {
    q: '“客户都在个人微信，迁到企微会流失”',
    a: '不是迁走客户，也不是让客户换 App。客户还在个人微信里，只是多了一个机构认证的企业微信联系人。老客分层、一对一邀请，不群发、不强拉；新客从第一天就在企微服务。先做愿意配合的高价值老客，用“健康档案、复诊提醒、服务记录不丢”作为理由。',
  },
  {
    q: '“个人微信也能聊天、拉群，为什么非要企业微信？”',
    a: '聊天当然可以，但我们要的不是聊天，是消息能稳定进入系统、AI 能生成草稿、顾问能确认、过程能审计、客户能交接。个人微信没有官方接口，只能靠手机/外挂自动化，既不稳也不安全。企业微信是微信生态里的官方企业入口，这件事才做得成。',
  },
  {
    q: '“企微看起来像办公软件，客户会不会反感？”',
    a: '客户几乎看不到“办公软件”：他还在个人微信里聊天，只是对方变成了机构认证的企业微信账号。对客户反而更正式、更有信任感：这是机构在服务，不是某个顾问的私人号。',
  },
  {
    q: '“搬迁麻烦 / 员工不会用 / 收费”',
    a: '第一，不用一次搬完：新客默认企微，老客分批邀请；第二，顾问只是多一个工作台，AI 帮忙整理和起草，实际工作量会下降；第三，企微确实有认证、席位、会话存档等成本，但和顾问离职带走客户、账号被封、服务纠纷无记录相比，这是基础设施投入。建议先小范围试点，用数据决定是否扩。',
  },
  {
    q: '“我们已经有个人微信 SCRM / 外挂工具”',
    a: '那类工具大多依赖非官方能力，账号风险、数据合规和服务连续性都不稳。可以先做一次风险盘点：哪些客户关系在个人号上、哪些服务记录缺失、哪些动作依赖外挂。然后把正式服务迁到企业微信的官方接口和会话存档上，个人微信保留做获客和关系维护。',
  },
  {
    q: '“能不能一键把个人微信好友搬到企业微信？”',
    a: '个人微信好友不能通过官方接口自动读取或批量导入，这也是为了保护用户隐私。实际做法是：顾问用企业微信的“联系我”二维码/客户联系功能，发到个人微信或当面邀请客户添加；新客从一开始就用企业微信，老客分层一对一迁移。不要用外挂群发或强制拉人。',
  },
];

const DEMO_STEPS = [
  '客户在个人微信里给机构的企微账号/服务群发一句：“晚上能吃面条吗？餐后血糖有点高。”',
  '顾问在企业微信工作台看到客户消息、患者档案/标签、待回复提醒。',
  '系统生成待确认的 AI 草稿，顾问修改后确认发送。',
  '客户在个人微信里收到回复，服务记录留存。',
  '切到管理视角：能看到服务记录、待确认操作和审计；再演示顾问换班/客户交接。',
];

const MIGRATION_STEPS = [
  { title: '先内部统一', text: '确定机构主体认证、企微管理员、服务分组和会话存档/客户授权的合规口径。' },
  { title: '小范围试点', text: '选 1 个顾问小组、1 个服务群、10–20 位愿意配合的老客 + 所有新客；先跑 2–4 周。' },
  { title: '老客分层迁移', text: '先迁高价值、活跃、愿意用健康服务的客户；理由讲“健康档案、复诊提醒、服务记录不丢”，不强制。' },
  { title: '新客默认企微', text: '从第一次接触开始就在企微建立客户关系和服务档案。' },
  { title: '看指标再扩', text: '客户添加率、回复及时率、服务记录完整度、草稿采纳率、顾问交接成功率、客户投诉/流失情况。' },
  { title: '个人微信保留为补充触点', text: '做熟人关系、转介绍、朋友圈触达；正式服务、群服务、档案和 AI 全部放在企业微信，避免长期双轨。' },
];

const BOUNDARIES = [
  '不说“个人微信用外挂一定封号、企业微信绝对安全”，而说“个人微信没有官方接口，外挂有风险；企业微信是官方合规路径，但仍需按规则运营”。',
  '不说“可以一键把个人微信好友搬过去”，而说“不能自动读取个人微信好友，需要一对一邀请和分层迁移”。',
  '不说“AI 替代顾问”，而说“AI 出草稿，顾问确认，机构留痕”。',
  '会话存档、客户联系、对外展示等企微能力需按企微规则开通；涉及客户同意的，按机构合规要求取得授权后再启用。',
  '医疗健康服务的话术和内容遵守机构所在地的行业合规要求，页面内容不构成法律或合规意见。',
];

export function WecomPitchPage() {
  usePageMeta('/wecom-sales-pitch');
  return (
    <main className="pitch-page">
      <section className="hero hero--compact pitch-hero">
        <div className="container hero__grid">
          <div className="hero__copy">
            <p className="eyebrow">企业微信 · 迁移说明</p>
            <h1>客户还在个人微信，<br />机构用企业微信<br />承接服务。</h1>
            <p className="lede">
              我们不是让客户从个人微信转到企业微信，也不是让客户下载企业微信。客户仍然在自己的个人微信里和顾问聊天；变的是：顾问用机构自己的企业微信账号来承接服务。
            </p>
            <div className="actions">
              <a className="btn btn--primary" href="#elevator">
                看 30 秒版本
                <Icon name="arrow" size={15} />
              </a>
              <a className="btn btn--ghost" href="#objections">
                看常见异议
              </a>
            </div>
          </div>
          <aside className="pitch-hero-card" aria-label="一句话讲清楚">
            <p className="pitch-hero-card__label">一句话讲清楚</p>
            <p className="pitch-hero-card__lead">
              个人微信是获客和人情，<br />
              <strong>企业微信才是机构能长期经营的客户资产和服务系统。</strong>
            </p>
            <ul>
              <li>客户不用下载新 App，仍在个人微信里聊</li>
              <li>顾问用机构企微承接服务、群和档案</li>
              <li>客户资产、服务记录和 AI 能力归机构</li>
            </ul>
          </aside>
        </div>
      </section>

      <nav className="pitch-toc" aria-label="页内导航">
        <div className="container pitch-toc__inner">
          <span>快速跳转</span>
          <a href="#elevator">30 秒</a>
          <a href="#three-minutes">3 分钟</a>
          <a href="#roles">分角色</a>
          <a href="#objections">异议处理</a>
          <a href="#demo">演示动线</a>
          <a href="#migration">迁移路径</a>
          <a href="#boundaries">表达红线</a>
        </div>
      </nav>

      <section className="section section--cream" id="elevator">
        <div className="container pitch-narrow">
          <div className="section-head">
            <p className="eyebrow">30 秒电梯稿</p>
            <h2>先让客户听懂：不是换微信，是换服务底座。</h2>
          </div>
          <blockquote className="pitch-quote">
            <p>
              “王总，我们不是让您把客户从个人微信搬走，也不是让客户装企业微信。客户还是在他自己的微信里跟顾问聊，顾问用机构的企业微信来承接。
            </p>
            <p>
              原因是个人微信没有官方接口，AI 无法稳定、合法地读取服务上下文，也做不了会话存档、审计和客户交接；用外挂工具又有封号风险，而且客户关系永远属于顾问个人号。
            </p>
            <p>
              上了企业微信之后，客户体验基本不变，但机构第一次能把‘客户联系、服务群、会话存档、AI 草稿、人工确认、审计’串成一条闭环。简单说：
              <strong>个人微信是获客和人情，企业微信才是机构能长期经营的客户资产和服务系统。</strong>”
            </p>
          </blockquote>
        </div>
      </section>

      <section className="section" id="three-minutes">
        <div className="container">
          <div className="section-head">
            <p className="eyebrow">3 分钟完整说服稿</p>
            <h2>先认同个人微信，再讲清为什么需要企业微信。</h2>
          </div>
          <div className="pitch-two-col">
            <article className="pitch-card">
              <span className="pitch-card__num">01</span>
              <h3>先承认个人微信的价值，不要否定对方</h3>
              <p>
                您现在的客户都在个人微信里，这没有问题。个人微信的信任感、熟人关系和转介绍，确实是私域最强的地方。我们今天不是让您放弃个人微信，而是把健康服务交付和客户资产放到企业微信上。
              </p>
            </article>
            <article className="pitch-card">
              <span className="pitch-card__num">02</span>
              <h3>两件事不是一回事</h3>
              <p>
                个人微信解决的是“认识客户、和客户保持关系”；企业微信解决的是“机构怎么接住客户、服务可追溯、客户可交接、AI 能参与”。客户可以继续在个人微信里聊，顾问用企业微信工作。客户那边几乎是无感的，变化主要发生在机构内部。
              </p>
            </article>
          </div>

          <div className="pitch-section-title">
            <p className="eyebrow">个人微信为什么接不了本系统</p>
            <h3>四个绕不过去的限制</h3>
          </div>
          <div className="pitch-reasons">
            {FOUR_REASONS.map((item, index) => (
              <article className="pitch-reason" key={item.title}>
                <span className="pitch-reason__num">0{index + 1}</span>
                <h4>{item.title}</h4>
                <p>{item.text}</p>
              </article>
            ))}
          </div>

          <div className="pitch-statement">
            <p className="eyebrow">用一句对比收束</p>
            <p>
              “个人微信免费，但隐藏成本很高：顾问离职带走客户、账号被封、服务无记录、AI 无法接入。企业微信有认证、席位和会话存档等投入，但换来的是
              <strong>客户属于机构、服务可审计、AI 能落地</strong>。这笔账不是‘多一个聊天软件’，是给机构补一套能长期复用的客户服务基础设施。”
            </p>
          </div>
        </div>
      </section>

      <section className="section section--soft" id="roles">
        <div className="container">
          <div className="section-head">
            <p className="eyebrow">对不同角色分别怎么说</p>
            <h2>同一件事，对老板、顾问、客户讲不同的话。</h2>
          </div>
          <div className="pitch-roles">
            {ROLE_SCRIPTS.map((item) => (
              <article className="pitch-role" key={item.role}>
                <p className="pitch-role__label">{item.role}</p>
                <h3>{item.lead}</h3>
                <ul>
                  {item.points.map((point) => (
                    <li key={point}>{point}</li>
                  ))}
                </ul>
                <blockquote>{item.quote}</blockquote>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="section section--cream" id="objections">
        <div className="container">
          <div className="section-head">
            <p className="eyebrow">常见异议处理</p>
            <h2>客户最常问的六个问题。</h2>
          </div>
          <div className="pitch-objections">
            {OBJECTIONS.map((item) => (
              <article className="pitch-objection" key={item.q}>
                <h3>{item.q}</h3>
                <p>{item.a}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="demo">
        <div className="container pitch-two-col pitch-two-col--wide">
          <div>
            <p className="eyebrow">现场演示动线</p>
            <h2>不要一上来讲架构，直接演一次服务闭环。</h2>
            <ol className="pitch-steps">
              {DEMO_STEPS.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
          <aside className="pitch-callout">
            <p className="pitch-callout__label">演示收束句</p>
            <p>
              “您看，客户没有换 App，但机构已经从‘顾问个人微信聊天’升级成‘有档案、有提醒、有 AI 辅助、有人确认、有审计的服务系统’。这套东西只有企业微信的官方接口接得住。”
            </p>
          </aside>
        </div>
      </section>

      <section className="section section--cream" id="migration">
        <div className="container">
          <div className="section-head">
            <p className="eyebrow">建议的迁移路径</p>
            <h2>不搞一刀切，先试点，再分层迁移。</h2>
          </div>
          <ol className="pitch-migration">
            {MIGRATION_STEPS.map((step, index) => (
              <li key={step.title}>
                <span className="pitch-migration__num">0{index + 1}</span>
                <h3>{step.title}</h3>
                <p>{step.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="section section--soft" id="boundaries">
        <div className="container pitch-narrow">
          <div className="section-head">
            <p className="eyebrow">表达红线与合规提醒</p>
            <h2>把话说诚实，才能长期合作。</h2>
          </div>
          <ul className="pitch-boundaries">
            {BOUNDARIES.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </section>

      <section className="pitch-cta">
        <div className="container pitch-cta__inner">
          <p className="eyebrow">收束句</p>
          <h2>客户还在个人微信里，<br />但客户资产、服务记录和 AI 能力终于属于机构。</h2>
          <div className="actions">
            <a className="btn btn--primary" href={WECOM_CONTACT_URL} target="_blank" rel="noopener noreferrer">
              预约体验
              <Icon name="arrow" size={15} />
            </a>
            <a className="btn btn--ghost pitch-cta__ghost" href="/llms.txt" target="_blank" rel="noopener noreferrer">
              给 Agent 看 /llms.txt
            </a>
          </div>
        </div>
      </section>
    </main>
  );
}
