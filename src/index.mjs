// vlln/loop — 定时循环插件：/loop 命令 + loop 工具，按间隔向当前 agent
// 重复投递 prompt（每轮 = agent.followup 排队一次新 turn，与 goal-session
// 同机制）。对齐 Claude Code 的 /loop 语义：固定间隔 / 自调节（模型每轮
// 可用工具调整或停止）/ 内置维护 prompt。
//
// 状态架构（0.7，对齐官方 goal 的数据平面）：
// - loop 的权威状态写在**会话日志**里：每次变更 append 一个 `plugin:loop/change`
//   事件（携带该会话变更后的完整 loop 列表），经 `ctx.sessionProjections`
//   注册 `loop` 投影单元折叠。client half 用框架自带的 `useProjection('loop')`
//   读——宿主把投影值经会话通道推给浏览器，**状态变化零网络往返即时可见**，
//   这是官方 goal bar 的同款机制，不是插件自造的轮询/SSE。
// - 附带收益：重启 harness 后会话日志仍在，loop 随会话复活（定时器按投影
//   状态重建，重锚为「复活时刻 + 一个间隔」，停机期间错过的轮次不追投）。
// - HTTP 路由只剩两个职责：浏览器→宿主的**写**通道（POST mutation，
//   与 goal 的 remote mutation 同构）和界面语言回传（?lang=）。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
// 投影 schema 必须用真 zod（官方 goal 同款：schemastery 的子集 API 没有
// .positive()/.strict()/.nullable()，而 sessionProjections 注册表按 zod 契约校验）。
import { z as zod } from 'zod'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'

const PLUGIN_ID = 'dsh-loop'

/**
 * 循环投递消息的来源标识（消息 source kind，生产者自有的合并式词表）。
 * 0.1 的 `{ kind: 'plugin', plugin }` 已退役：v4 会话格式拒绝 `kind: 'plugin'`
 * （消息落盘/重载时报「requires a producer-owned source kind」），旧日志由
 * 迁移器改写成 `plugin:${plugin}`——故沿用同一字面量保持新旧日志同源。
 */
const LOOP_SOURCE_KIND = `plugin:${PLUGIN_ID}`

/** client half 的 mutation/语言回传路由（与 client/index.tsx 的 LOOPS_PATH 一致）。 */
export const LOOPS_PATH = '/plugins/dsh-loop/loops'

/**
 * 设置命名空间 = 声明 `Config` schema 的条目 id（= cordis.patch.yml 的 insert
 * 条目 id）。用户可在设置页（client half 注册进官方 plugins.bundle.config 槽的
 * 「dsh-loop」包页卡片）选择是否把插件工具注入模型工具集。
 */
export const LOOP_SETTINGS_NAMESPACE = 'dsh-loop'

/** 设置默认值（消费端唯一权威；schema default 与 readConfig 补缺同源）。 */
export const LOOP_SETTINGS_DEFAULTS = Object.freeze({
  loop: true,
})

/**
 * 一轮循环注入的结构化文本（对齐官方 goal_round 的 XML 包裹格式）：
 * 首行元信息（loop id、轮次），空行后是用户 prompt 本体。
 */
function renderLoopRound(loopId, round, prompt) {
  return '<loop_round>\n'
    + `Loop: ${loopId}\n`
    + `Round: ${round}\n\n`
    + prompt + '\n'
    + '</loop_round>'
}

/** 循环终止注入：告知 agent 该 loop 不再产生轮次（含停因）。 */
function renderLoopEnd(loopId, prompt, reason) {
  return '<loop_end>\n'
    + `Loop: ${loopId}\n`
    + `Reason: ${reason}\n\n`
    + `The loop for the following prompt has stopped and will not inject further rounds:\n${prompt}\n`
    + '</loop_end>'
}

/**
 * 用户可写设置（保存即生效，无需重启：宿主把标了 `.volatile()` 的叶换成实时
 * 引用原地提交，**不重挂载**条目，随后发 `loader/volatile-update`；本插件重读
 * 快照并按工具表动态注册/注销各工具。工具 schemas 在每次会话组装与每轮 prompt
 * 组装时实时解析当前全局工具层，没有按 session 快照——因此新会话立即生效，
 * 存量会话的下一轮同样读到新工具集；开→关方向会让在飞会话的模型下一轮起看不到
 * 对应工具（工具调用记录无法对账的代价，已在 README 说明取舍）。`/loop` 命令
 * （用户侧）不受此开关影响。）
 * 字段名 = 注入模型工具集的插件工具名（与下方 toolDefinitions 的 key、client
 * half 的 LOOP_TOOL_FIELDS 三处同源）；`false` = 该工具从 agent 的
 * `tools.schemas` 中消失（模型看不到、调不动）。设置页每个工具一个官方
 * 质感的 Switch，工卡内附详细工具说明。
 */
export function buildSettingsSchema() {
  return z.object({
    loop: z.boolean().default(LOOP_SETTINGS_DEFAULTS.loop).volatile(),
  })
}

/** 条目 Config：宿主按它校验条目 config，并把 volatile 叶注入 apply 的 config。 */
export const Config = buildSettingsSchema()

/** 保持既有导出面（同一条 Config schema 实例）。 */
export const LOOP_SETTINGS_SCHEMA = Config

/** volatile 叶引用（宿主 createVolatile 注入：冻结对象、唯一自有键 get）。 */
function isConfigRef(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.get === 'function' && Object.keys(value).length === 1
}

/** 解引用：volatile 叶取当前值；数组/普通对象递归。 */
function unwrap(value) {
  if (isConfigRef(value)) return unwrap(value.get())
  if (Array.isArray(value)) return value.map(unwrap)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unwrap(child)]))
}

/** 读配置快照：解引用 volatile 叶 + 与默认值合并补缺。 */
export function readSettings(config) {
  const next = unwrap(config ?? {})
  return { ...LOOP_SETTINGS_DEFAULTS, ...(next !== null && typeof next === 'object' ? next : {}) }
}

// 内置维护 prompt（bare `/loop` 用），对齐 Claude Code 文档描述的三件事。
const MAINTENANCE_PROMPT = [
  '这是 loop 维护轮次。按顺序处理：',
  '1. 继续会话中未完成的工作；',
  '2. 照看当前分支的 pull request（评审意见、失败 CI、合并冲突）；',
  '3. 无待办时做一次小的清理（修一个 flaky test、删一条过时注释）。',
  '不要发起范围外的新事项。完成后用 loop 工具停止，或按需要调整间隔。',
].join('\n')

/** 解析 `5m`/`30s`/`1h`/`2d` 或裸数字（分钟）；无法解析返回 null。 */
function parseIntervalMs(raw) {
  const match = /^(\d+)([smhd])?$/.exec(raw.trim())
  if (match === null) return null
  const value = Number(match[1])
  const unit = match[2] ?? 'm'
  const seconds = { s: 1, m: 60, h: 3600, d: 86400 }[unit]
  return value * seconds * 1000
}

/** 人类可读间隔（用于命令回显）。 */
function formatInterval(ms) {
  const minutes = ms / 60000
  if (minutes >= 1440) return `${minutes / 1440}d`
  if (minutes >= 60) return `${minutes / 60}h`
  if (minutes >= 1) return `${minutes}m`
  return `${ms / 1000}s`
}

/**
 * Node half 的界面语言：宿主没有 locale 服务（官方命令面板的中文来自客户端写死的
 * 官方命令表），语言偏好只存在于浏览器侧。所以语言由 client half 在 mutation/心跳
 * 路由上回传（`?lang=`），这里只采纳白名单值；缺失、未知或非法类型一律忽略。
 * 从未收到过回传时为 'en'——与官方命令一致，headless/CLI 场景输出稳定。
 */
const SUPPORTED_UI_LANGUAGES = ['zh', 'en']
const DEFAULT_UI_LANGUAGE = 'en'

/**
 * 用户可见文案（命令面板 description + 命令回执）。模型面文案不在此表：工具
 * description、注入会话的维护 prompt 等保持英文。
 */
const COMMAND_COPY = {
  en: {
    description: 'Run prompts on a schedule (multiple loops per session): /loop [interval] <prompt> | /loop stop [id] | /loop list',
    emptyUsage: [
      'No active loop.',
      'Usage: /loop [interval] <prompt> — e.g. /loop 5m check the deploy',
      'Bare /loop runs the built-in maintenance prompt.',
      'Multiple loops may run in parallel; stop one with /loop stop <id>.',
    ].join('\n'),
    listRow: (loop) => `${loop.id}: every ${formatInterval(loop.intervalMs)} — ${loop.prompt}`,
    loopStopped: (id) => `Loop ${id} stopped.`,
    unknownLoop: (id) => `No active loop with id ${id}.`,
    stoppedMany: (count) => `Stopped ${count} loop${count > 1 ? 's' : ''}.`,
    nothingToStop: 'No active loop to stop.',
    nothingToClear: 'No active loop to clear.',
    started: (loop, intervalMs) => `${loop.id} started: every ${formatInterval(intervalMs)} — ${loop.prompt}`,
  },
  zh: {
    description: '按计划重复投递 prompt（同一会话可并行多个循环）：/loop [interval] <prompt> | /loop stop [id] | /loop list',
    emptyUsage: [
      '没有活动循环。',
      '用法：/loop [interval] <prompt> — 例如 /loop 5m 检查部署',
      '裸 /loop 使用内置维护 prompt。',
      '多个循环可并行；用 /loop stop <id> 停止其中一个。',
    ].join('\n'),
    listRow: (loop) => `${loop.id}：每 ${formatInterval(loop.intervalMs)} — ${loop.prompt}`,
    loopStopped: (id) => `循环 ${id} 已停止。`,
    unknownLoop: (id) => `没有 id 为 ${id} 的活动循环。`,
    stoppedMany: (count) => `已停止 ${count} 个循环。`,
    nothingToStop: '没有可停止的活动循环。',
    nothingToClear: '没有可清除的活动循环。',
    started: (loop, intervalMs) => `${loop.id} 已启动：每 ${formatInterval(intervalMs)} — ${loop.prompt}`,
  },
}

/**
 * `plugin:loop/change` 会话事件的载荷 schema：变更后该会话的**完整** loop 列表
 * （投影契约——携带状态的事件必须携带完整状态，绝不携带裸增量）。
 * 每行就是 client 渲染一行的全部所需（含倒计时锚点 lastDeliveredAt）。
 */
const loopRowSchema = zod.object({
  id: zod.string().min(1),
  prompt: zod.string(),
  intervalMs: zod.number().positive(),
  paused: zod.boolean(),
  createdAt: zod.number(),
  lastDeliveredAt: zod.number(),
  // 暂停时刻冻结的剩余毫秒（unpaused 时无意义，恒为 null；暂停语义 =
  // 冻结倒计时，恢复时按剩余量续跑而不是重新计时）。
  remainingMs: zod.number().nullable().default(null),
  // 已投递轮次计数（<loop_round> 注入的 Round 元信息；重启后随日志续计）。
  deliveries: zod.number().default(0),
})

/** 投影单元状态（严格可检查点化）：全量行列表，null 表示从无 loop。 */
const loopProjectionStateSchema = zod.object({
  loops: zod.array(loopRowSchema).nullable(),
}).strict()

/**
 * `loop` 投影单元：折叠 `plugin:loop/change` 事件，wire 视图 = 行数组（无 loop 时 null）。
 * stateVersion 1：首个版本。
 */
const loopProjectionDefinition = {
  key: 'loop',
  stateSchema: loopProjectionStateSchema,
  stateVersion: 2,
  init: () => ({ loops: null }),
  apply: (state, event) => {
    if (event.type !== 'plugin:loop/change') return state
    return { loops: event.data.loops.length === 0 ? null : event.data.loops }
  },
  wire: {
    viewSchema: zod.array(loopRowSchema).nullable(),
    view: (state) => state.loops,
  },
}

// 命名导出（cordis 插件模块形态；宿主 describe 经 loader.unwrapExports 取
// 模块面读 `Config`——有 default 时只看 default，故不设 default 导出）。
export const name = 'loop'
// agents 定位/校验当前 agent；commands 注册 /loop；tools 注册 loop 工具；
// timer 提供 ctx.interval（生命周期管理的定时器）；webServer 提供 mutation/
// 语言回传路由；sessionProjections 提供会话投影注册表（loop 状态的 wire 面）。
export const inject = ['agents', 'commands', 'tools', 'timer', 'webServer', 'sessionProjections']

export function apply(ctx, config) {
    // 运行时表：loopId -> runtime row。row 的**业务字段镜像投影行**（id/prompt/
    // intervalMs/paused/createdAt/lastDeliveredAt），外加宿主私有件（agent 引用
    // 与定时器 disposer，不进投影）。事件是唯一事实源：每次业务字段变化后
    // commitSession 把该会话的全量行 append 进日志。
    const loops = new Map()
    let loopSeq = 0
    /** loop 投影注册句柄（异步注册完成后才可 stateOf 读取）。 */
    let loopProjectionHandle
    /** 注册完成前创建的 agent：注册落地后补做 rehydrate（见下方注册 effect）。 */
    const pendingRehydration = new Set()
    // 设置快照（apply 的第二个参数 = 宿主校验后的条目 config；volatile 叶是实时
    // 引用，每次重读解引用取最新值，别缓存引用本身）。
    let settings = readSettings(config)

    // 界面语言（见模块头的语言契约）：只有白名单回传才改变它。命令面板的
    // description 是静态字符串，语言翻转只能整条重注册——这是本插件语言回传
    // 触发的唯一注册面动作（dock/设置卡/工具注册都不受影响）。
    let uiLanguage = DEFAULT_UI_LANGUAGE
    const copy = () => COMMAND_COPY[uiLanguage] ?? COMMAND_COPY[DEFAULT_UI_LANGUAGE]
    let disposeLoopCommand = null
    const registerLoopCommand = () => {
      disposeLoopCommand = ctx.commands.register({
        name: 'loop',
        description: copy().description,
        // 语言中性：保持原样（不随语言变化）。
        input: { hint: '[interval] <prompt>' },
        handler: (invocation) => {
          const raw = invocation.rawInput.trim()
          if (raw === '' || raw === 'list') {
            const active = agentLoops(invocation.agent)
            if (active.length === 0) {
              return { kind: 'success', text: copy().emptyUsage }
            }
            return {
              kind: 'success',
              text: active.map(loop => copy().listRow(loop)).join('\n'),
            }
          }
          // stop [id]：停指定 loop（限本 agent），无 id 停全部。
          const stopMatch = /^stop(?:\s+(\S+))?$/.exec(raw)
          if (stopMatch !== null) {
            const target = stopMatch[1]?.trim()
            if (target !== undefined) {
              const hit = agentLoops(invocation.agent).find(loop => loop.id === target)
              return hit !== undefined && stopLoop(hit.id)
                ? { kind: 'success', text: copy().loopStopped(target) }
                : { kind: 'error', text: copy().unknownLoop(target) }
            }
            const stopped = stopAgentLoops(invocation.agent)
            return stopped > 0
              ? { kind: 'success', text: copy().stoppedMany(stopped) }
              : { kind: 'error', text: copy().nothingToStop }
          }
          if (raw === 'clear') {
            const stopped = stopAgentLoops(invocation.agent)
            return stopped > 0
              ? { kind: 'success', text: copy().stoppedMany(stopped) }
              : { kind: 'error', text: copy().nothingToClear }
          }
          // 前导 token 是间隔则剥掉，否则用默认 1 分钟（模型每轮可用工具调整）。
          const tokens = raw.split(/\s+/)
          const intervalMs = parseIntervalMs(tokens[0])
          const prompt = intervalMs === null ? raw : tokens.slice(1).join(' ')
          const finalPrompt = prompt.trim() === '' ? MAINTENANCE_PROMPT : prompt
          const state = startLoop(invocation.agent, finalPrompt, intervalMs ?? 60_000)
          return {
            kind: 'success',
            text: copy().started(state, intervalMs ?? 60_000),
          }
        },
      })
    }

    /**
     * 采纳一次语言回传；返回语言是否变化。非白名单值（含非字符串/缺失）不改变
     * 状态——该路由是只读语义，任何输入都不得引起抛错或状态污染。
     */
    const adoptUiLanguage = (raw) => {
      if (typeof raw !== 'string' || !SUPPORTED_UI_LANGUAGES.includes(raw)) return false
      if (raw === uiLanguage) return false
      uiLanguage = raw
      return true
    }

    /** 业务行的投影投影快照（去掉宿主私有件）。 */
    function projectionRowOf(state) {
      return {
        id: state.id,
        prompt: state.prompt,
        intervalMs: state.intervalMs,
        paused: state.paused === true,
        createdAt: state.createdAt,
        lastDeliveredAt: state.lastDeliveredAt ?? state.createdAt,
        remainingMs: state.paused === true ? (state.remainingMs ?? state.intervalMs) : null,
        deliveries: state.deliveries ?? 0,
      }
    }

    /**
     * 把一个会话的全量 loop 行写进会话日志（`plugin:loop/change`）。事件提交即驱动
     * 投影折叠，浏览器经会话通道即时收到新视图——这是整个插件唯一的读通道。
     * 写失败（例如只读实例）不阻断运行时：宿主进程内表仍是本轮次的权威，
     * 仅丧失跨重启持久性与 client 同步（记诊断日志）。
     */
    function commitSession(agent) {
      const rows = [...loops.values()]
        .filter(state => state.agent === agent)
        .map(projectionRowOf)
      try {
        appendPluginRecord(agent.session, 'plugin:loop/change', { loops: rows })
      } catch (error) {
        console.warn(`loop: failed to commit loop/change for session ${agent.id}:`, error)
      }
    }

    /**
     * 停一个指定 loop；返回是否停到。默认向 agent 注入一条 <loop_end>
     * 终止告知（用户语义：loop 停止也是一次上下文注入，让 agent 知道
     * 不再会有后续轮次）。`silent` 用于 agent 已死的清理路径——死 agent
     * 无法消费注入。
     */
    function stopLoop(loopId, { silent = false } = {}) {
      const state = loops.get(loopId)
      if (state === undefined) return false
      state.dispose()
      loops.delete(loopId)
      commitSession(state.agent)
      if (!silent && ctx.agents.get(state.agent.id) === state.agent) {
        try {
          state.agent.followup(createUserMessage({
            content: [{ type: 'text', text: renderLoopEnd(state.id, state.prompt, 'stopped') }],
            source: { kind: LOOP_SOURCE_KIND, loopId: state.id, end: true },
          }))
        } catch {
          // 注入失败（例如 agent 正销毁）不阻断停止本身。
        }
      }
      return true
    }

    /** 停一个 agent 的全部 loop（注入终止告知）；返回停掉的数量。 */
    function stopAgentLoops(agent) {
      let stopped = 0
      for (const [loopId, state] of [...loops]) {
        if (state.agent !== agent) continue
        if (stopLoop(loopId)) stopped += 1
      }
      return stopped
    }

    /** 该 agent 的全部活动 loop。 */
    function agentLoops(agent) {
      return [...loops.values()].filter(state => state.agent === agent)
    }

    /**
     * 为一个运行时行装上定时器（start 与 rehydrate 共用）。每 tick：agent
     * 已销毁则停止；忙则跳过本轮（不堆积 inbox）；暂停则冻结（goal 同款
     * pause 语义）。空闲则 followup 投递 prompt，并把 lastDeliveredAt 写回
     * 会话日志（client 倒计时锚点随之精确）。
     */
    /**
     * 把一个 loop 的注入排进 agent inbox。机制（用户澄清的语义）：注入即一
     * 次 followup 排队——agent 空闲则立刻开一轮；agent 在 turn 中则在当前
     * turn 结束后被消费。因此**忙不跳过**：漏掉 tick 等于漏掉一整轮。但
     * 一个 loop 至多允许一条在途注入——turn 很长时多个 tick 不堆积重复
     * 轮次（排队中的那条已代表「欠一轮」）。
     */
    function enqueueInjection(state) {
      const agent = state.agent
      const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
        .some(message => message.source?.kind === LOOP_SOURCE_KIND && message.source?.loopId === state.id)
      if (pending) return false
      const round = (state.deliveries ?? 0) + 1
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: renderLoopRound(state.id, round, state.prompt) }],
        source: { kind: LOOP_SOURCE_KIND, loopId: state.id, round },
      }))
      state.deliveries = round
      state.lastDeliveredAt = Date.now()
      commitSession(agent)
      return true
    }

    /**
     * 为一个运行时行装上定时器（start 与 rehydrate 共用）。暂停时定时器
     * 照常空转（tick 无操作），倒计时状态全部由 remainingMs/lastDeliveredAt
     * 承载——恢复路径按剩余量续排，不是重新计时。
     */
    function armTimer(state) {
      const agent = state.agent
      const deliver = () => {
        if (ctx.agents.get(agent.id) !== agent) {
          stopLoop(state.id, { silent: true })
          return
        }
        if (state.paused) return
        enqueueInjection(state)
      }
      state.deliver = deliver
      state.dispose = ctx.interval(deliver, state.intervalMs)
    }

    /**
     * 暂停后恢复：先按冻结的 remainingMs 排一个一次性 timeout，到点后注入
     * 一轮并回到 interval 节奏（interval 的相位无所谓准不准——剩余量到期
     * 这一轮本身就是续点）。
     */
    function resumeTimer(state) {
      state.dispose()
      const agent = state.agent
      const remaining = Math.max(0, state.remainingMs ?? state.intervalMs)
      state.dispose = ctx.timeout(() => {
        if (ctx.agents.get(agent.id) !== agent || state.paused) return
        state.dispose()
        armTimer(state)
        state.deliver()
      }, remaining)
    }

    function startLoop(agent, prompt, intervalMs) {
      const id = `loop-${++loopSeq}`
      const state = {
        id,
        agent,
        prompt,
        intervalMs,
        createdAt: Date.now(),
        lastDeliveredAt: Date.now(),
        paused: false,
        dispose: undefined,
        deliver: undefined,
      }
      armTimer(state)
      loops.set(id, state)
      commitSession(agent)
      // 命令路径（用户敲 /loop）：agent 此刻空闲，立即投递第一轮；
      // 工具路径（模型 turn 内 loop start）：agent 忙，deliver 会跳过，
      // 本轮结束后由 interval 接管——两种场景都正确。
      state.deliver()
      return state
    }

    /**
     * 会话复活时的循环重建：agent 上线后读 `loop` 投影的当前状态（由日志
     * 事件折叠而来），为每个非终止行重建定时器。重锚语义：停机期间错过的
     * 轮次不追投，下一次投递在「现在 + 一个间隔」；lastDeliveredAt 也重置
     * 到现在（否则 client 倒计时显示负值/立即到期），并补一个 `plugin:loop/change`
     * 事件让日志与运行态一致。幂等：已在运行时表里的行不动（HMR 重挂载
     * 场景下 agent 不重建，不会走到这里）。
     */
    function rehydrateAgent(agent) {
      if (loopProjectionHandle === undefined) {
        pendingRehydration.add(agent)
        return
      }
      pendingRehydration.delete(agent)
      let rows
      try {
        rows = loopProjectionHandle.stateOf(agent.session)?.loops ?? null
      } catch (error) {
        return
      }
      if (rows === null || rows.length === 0) return
      const now = Date.now()
      let added = false
      for (const row of rows) {
        if (loops.has(row.id)) continue
        const match = /^loop-(\d+)$/.exec(row.id)
        if (match !== null) loopSeq = Math.max(loopSeq, Number(match[1]))
        const paused = row.paused === true
        const state = {
          id: row.id,
          agent,
          prompt: row.prompt,
          intervalMs: row.intervalMs,
          createdAt: row.createdAt,
          // 未暂停行重锚为「现在」（停机期不追投）；暂停行保留冻结语义
          // （lastDeliveredAt 仅作展示锚点，倒计时由 remainingMs 承载）。
          lastDeliveredAt: now,
          paused,
          remainingMs: paused ? Math.max(0, row.remainingMs ?? row.intervalMs) : null,
          deliveries: row.deliveries ?? 0,
          dispose: undefined,
          deliver: undefined,
        }
        armTimer(state)
        loops.set(row.id, state)
        added = true
      }
      // 重锚后补一个事件：投影的 lastDeliveredAt 与运行态一致，client 倒计时准确。
      if (added) commitSession(agent)
    }

    /** 变更操作（HTTP POST 与工具/命令共用的唯一入口）：就地改行 + 提交日志。 */
    function mutateLoop(state, payload) {
      if (payload.op === 'stop') {
        return stopLoop(state.id) ? { ok: true } : { ok: false, error: 'already stopped' }
      }
      if (payload.op === 'pause') {
        if (!state.paused) {
          state.paused = true
          // 冻结倒计时：记下距下一次注入的剩余量（恢复时按它续跑，不是
          // 重新计时；重启复活同样按剩余量续跑）。
          const elapsed = Date.now() - (state.lastDeliveredAt ?? state.createdAt)
          state.remainingMs = Math.max(0, state.intervalMs - Math.max(0, elapsed))
        }
      } else if (payload.op === 'resume') {
        if (state.paused) {
          state.paused = false
          // 续跑而非重计：按冻结的剩余量排一次性 timeout，到点后回到
          // interval 节奏（详见 resumeTimer）。
          resumeTimer(state)
        }
      } else if (payload.op === 'edit') {
        let changed = false
        if (typeof payload.prompt === 'string' && payload.prompt.trim() !== '') {
          state.prompt = payload.prompt
          changed = true
        }
        if (typeof payload.interval === 'string') {
          const intervalMs = parseIntervalMs(payload.interval)
          if (intervalMs === null) {
            return { ok: false, error: `unparsable interval: ${payload.interval}` }
          }
          if (intervalMs !== state.intervalMs) {
            state.dispose()
            state.intervalMs = intervalMs
            if (state.paused) {
              // 暂停中改间隔：冻结续存，剩余量 capped 到新间隔（比例不缩
              // 放——简单可预期），重排 armTimer（暂停时空转，恢复时由
              // resumeTimer 重排）。
              state.remainingMs = Math.min(state.remainingMs ?? intervalMs, intervalMs)
              armTimer(state)
            } else {
              armTimer(state)
              // 改间隔重锚基线，避免沿用旧基线导致立即补投或长时间空窗。
              state.lastDeliveredAt = Date.now()
            }
          }
          changed = true
        }
        if (!changed) {
          return { ok: false, error: 'edit needs a prompt or an interval' }
        }
      } else {
        return { ok: false, error: `unknown op: ${payload.op}` }
      }
      commitSession(state.agent)
      return { ok: true }
    }

    // client half 的写通道（POST mutation）+ 语言回传（GET/POST ?lang=）。
    // 读列表（GET）保留为调试/兼容端点，但 client 不再依赖它——投影是唯一读通道。
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: LOOPS_PATH,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://dsh.internal')
          const method = (req.method ?? 'GET').toUpperCase()
          // 语言回传：采纳白名单值；翻转时重注册命令（description 以当前语言为准）。
          if (adoptUiLanguage(url.searchParams.get('lang'))) {
            disposeLoopCommand?.()
            registerLoopCommand()
          }
          if (method === 'POST') {
            let body = ''
            for await (const chunk of req) body += String(chunk)
            let payload = {}
            try {
              payload = JSON.parse(body) ?? {}
            } catch {
              // 非 JSON body → 空 payload（下面按缺 id 400）。
            }
            const id = String(payload.id ?? '').trim()
            if (id === '') {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error: 'mutation needs a loop id' }))
              return
            }
            // op：缺省 'stop'（向后兼容旧 client 的 {id} stop 语义）；
            // pause/resume/edit 对齐官方 goal bar 的三功能。
            const op = String(payload.op ?? 'stop')
            const state = loops.get(id)
            if (state === undefined) {
              res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, id }))
              return
            }
            const result = mutateLoop(state, { ...payload, op })
            if (!result.ok) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, id, error: result.error }))
              return
            }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: true, id, op }))
            return
          }
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const rows = []
          for (const [loopId, state] of loops) {
            if (sessionId !== '' && state.agent.id !== sessionId) continue
            const row = projectionRowOf(state)
            rows.push({
              ...row,
              id: loopId,
              agentId: state.agent.id,
              intervalText: formatInterval(state.intervalMs),
              nextTickAt: row.lastDeliveredAt + state.intervalMs,
            })
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          // uiLanguage 是加法字段：现有消费者只读 loops，多一个字段无影响。
          res.end(JSON.stringify({ loops: rows, uiLanguage }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: message }))
        }
      },
    }), 'loop: mutation + language route')

    // 异步注册 `loop` 投影单元。注册完成后立刻盘点全部在册 agent 补做
    // rehydrate——`agent/created` 可能先于注册完成触发（句柄未就绪时
    // rehydrate 早退），只靠事件钩子会漏掉这批 agent。
    ctx.effect(async () => {
      registerLoopCommand()
      loopProjectionHandle = await ctx.sessionProjections.register(loopProjectionDefinition)
      for (const agent of ctx.agents.list()) rehydrateAgent(agent)
      for (const agent of [...pendingRehydration]) rehydrateAgent(agent)
    }, 'loop: projection registration')

    // agent 上线即复活其会话的 loop（进程重启后的续跑入口）。
    ctx.on('agent/created', ({ agent }) => {
      // 投影注册是异步的；此时句柄可能尚未就绪，退化为下一轮事件再读。
      // 官方注册表与 agents 注册顺序保证业务插件 apply 时两者服务已可用，
      // 句柄 await 在 effect 里排队，先于绝大多数 agent 创建完成。
      ctx.setTimeout(() => { rehydrateAgent(agent) }, 0)
    })

    // agent 销毁时清理其全部循环，防止 Map 泄漏与对已死 agent 的定时投递。
    // 注意：不 commit——agent/session 已死，日志不可再写；会话日志中的行
    // 由下次复活时的 rehydrate 重新解释（agent 再上线即续跑）。
    ctx.on('agent/disposed', (payload) => {
      for (const [loopId, state] of [...loops]) {
        if (state.agent !== payload.agent) continue
        // 死 agent 无法消费注入也无法再写日志：纯运行时清理。
        state.dispose()
        loops.delete(loopId)
      }
    })

    /** 工具：模型自调节入口（start/stop/status/list）。设置页可按工具开关——
     * 见 LOOP_SETTINGS_SCHEMA：宿主原地提交 volatile 叶后发 `loader/volatile-update`，
     * 此处重读快照并按 toolDefinitions 表动态注册/注销对应工具，保存即对新会话
     * 生效（无需重启进程）。关闭后 agent 的 tools.schemas 中没有该工具（模型
     * 看不到、调不动），/loop 命令与状态路由照常（用户侧能力）。 */
    // 工具定义表：key = LOOP_SETTINGS_SCHEMA 的字段名 = 工具注册名。新增
    // 工具 = 在此加一条，并在 client half 的 LOOP_TOOL_FIELDS 同步加一行
    // 设置卡片字段（设置页每个工具独立开关）。
    const toolDefinitions = {
      loop: defineTool({
        name: 'loop',
        description: 'Manage timed loops on the current agent. '
          + 'A loop injects its prompt as a user message once per interval; '
          + 'each injection starts a fresh turn, or is queued for the end of the current turn. '
          + 'Multiple loops may run in parallel; start always adds one.',
        parameters: {
          action: {
            type: 'string',
            required: true,
            enum: ['start', 'stop', 'status', 'list'],
            description: '"start" creates a new loop; "stop" stops the loop named by loop_id, or all loops of this session when loop_id is omitted; "status"/"list" list the active loops of this session.',
          },
          prompt: {
            type: 'string',
            description: 'For "start": the text injected every interval. Keep it self-contained — each injection is a fresh turn.',
          },
          interval: {
            type: 'string',
            description: 'For "start": time between injections as a number plus unit suffix, e.g. "30s", "5m" (default unit minutes), "1h", "2d". Defaults to "1m".',
          },
          loop_id: {
            type: 'string',
            description: 'For "stop": the exact loop id (loop-<N>) from a start result or a status/list output. Omit to stop every loop of this session.',
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        execute: async (args) => {
          // 工具在 agent turn 内执行：当前发起者即循环的宿主。
          const agent = ctx.agents.currentInitiator()
          if (agent === undefined) throw new Error('loop tool requires an active agent turn')
          switch (args.action) {
            case 'start': {
              if (typeof args.prompt !== 'string' || args.prompt.length === 0) {
                throw new Error('loop start needs a prompt')
              }
              const intervalMs = typeof args.interval === 'string'
                ? (parseIntervalMs(args.interval) ?? 60_000)
                : 60_000
              const state = startLoop(agent, args.prompt, intervalMs)
              return `${state.id} started: every ${formatInterval(intervalMs)} — ${args.prompt}`
            }
            case 'stop': {
              const target = typeof args.loop_id === 'string' ? args.loop_id : undefined
              if (target !== undefined) {
                const hit = agentLoops(agent).find(s => s.id === target)
                return hit !== undefined && stopLoop(hit.id)
                  ? `loop ${target} stopped`
                  : `no active loop with id ${target}`
              }
              const stopped = stopAgentLoops(agent)
              return stopped > 0 ? `stopped ${stopped} loop${stopped > 1 ? 's' : ''}` : 'no active loop'
            }
            case 'status':
            case 'list': {
              const active = agentLoops(agent)
              return active.length === 0
                ? 'no active loop'
                : active.map(s => `${s.id}: every ${formatInterval(s.intervalMs)} — ${s.prompt}`).join('\n')
            }
            default:
              throw new Error(`unknown loop action: ${String(args.action)}`)
          }
        },
      }),
    }
    const loopToolDisposers = new Map()
    const applyLoopTools = () => {
      for (const [name, definition] of Object.entries(toolDefinitions)) {
        const enabled = settings[name] !== false
        if (enabled && !loopToolDisposers.has(name)) {
          loopToolDisposers.set(name, ctx.tools.register(definition))
        } else if (!enabled && loopToolDisposers.has(name)) {
          loopToolDisposers.get(name)()
          loopToolDisposers.delete(name)
        }
      }
    }
    applyLoopTools()
    // 配置热更新：宿主原地提交 volatile 叶（不重挂载）后重读快照，按最新值重算
    // 注册/注销（幂等 no-op：值未变的工具不动）。
    ctx.effect(() => ctx.on('loader/volatile-update', () => {
      settings = readSettings(config)
      applyLoopTools()
    }), 'loop: tool exposure settings')
}
