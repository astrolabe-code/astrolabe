/**
 * ★★★ **个人版适配层** —— 把边车的简洁形状，翻译成前端组件认识的形状
 *
 * ## 为什么需要这一层
 *
 * ```\n * 社区版 Django 返回   {ok, data:{...}} / 平铺 / 字段叫 seq、node_snapshot、is_public…\n * 个人版边车返回       {ok, data:{items:[{vid,kind,name,no,rel_path}]}}   （只有真需要的字段）\n * ```\n *
 * 所有者 2026-10-29 定：**让边车保持简洁，适配放在前端**（`query/` 本来就是适配层）。
 *
 * ⚠★ 因此个人版**不模拟** Django 的响应：不在边车里堆 `is_public` / `state` /
 *   `moderation_reason` 这些个人版根本不存在的字段，而是这里补默认值。
 *
 * ## 用法
 *
 * ```ts\n * const hooks = personalApi\n * queryFn: () => hooks ? hooks.graphNodes(ref, limit, offset) : unwrap(await apiGet(...))\n * ```\n */

import type { Note, NoteKind } from './types'
import type {
  CardInfo,
  CardLink,
  CardSearchHit,
  NodeSearchHit,
  FileTreeData,
  SourceFile,
} from './code'
import type { GraphNode } from '../lib/mergeGraph'

// ---------------------------------------------------------------- 基础请求

async function call<T>(
  method: string, path: string, body?: unknown, signal?: AbortSignal,
): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  })
  const j = await r.json()
  if (!j || j.ok !== true) throw new Error((j && j.error) || `请求失败（${r.status}）`)
  return j.data as T
}

const get = <T>(p: string) => call<T>('GET', p)
const post = <T>(p: string, b?: unknown, signal?: AbortSignal) => call<T>('POST', p, b ?? {}, signal)
const patch = <T>(p: string, b: unknown) => call<T>('PATCH', p, b)
const put = <T>(p: string, b: unknown) => call<T>('PUT', p, b)
const del = <T>(p: string) => call<T>('DELETE', p)

// ---------------------------------------------------------------- 形状适配

/** 边车节点 → `GraphNode`（组件只认这一种） */
function toGraphNode(n: any): GraphNode {
  return {
    vid: Number(n.vid),
    // ⚠ 个人版没有 uid 概念；用「kind#路径#名字」合成一个稳定的可读标识
    uid: `${n.kind}#${n.rel_path}#${n.name}`,
    kind: String(n.kind || ''),
    name: String(n.name || ''),
    qname: String(n.qname || ''),
    rel_path: String(n.rel_path || ''),
    line: Number(n.line || 0),
    line_end: Number(n.line_end ?? -1),
    // ★ 签名（`static int f(int a)`）—— 面板上显示，帮人少点开一次文件
    signature: String(n.signature || ''),
    // ★ 语言（后端按扩展名推断后存在节点属性上，见 graphdb._code_rows）
    lang: String(n.lang || ''),
    origin: String(n.origin || 'parsed'),
    parent_uid: '',
  } as unknown as GraphNode
}

/** 边车笔记 → `Note`（补上个人版不存在的字段，保持组件不用改） */
function toNote(n: any, body = ''): Note {
  const vid = Number(n.node_vid || 0)
  return {
    id: Number(n.id || 0),
    ref: String(n.ref || ''),
    origin: String(n.origin || 'human'),
    created_by_display: '我',
    node_id: vid,
    kind: (n.kind || 'flash') as NoteKind,
    title: String(n.title || ''),
    seq: Number(n.no || 0),
    node_snapshot: {
      vid,
      name: String(n.node_name || ''),
      kind: '',
      qname: '',
      rel_path: String(n.rel_path || ''),
      line: Number(n.line || 0),
      line_end: -1,
    },
    body,
    card_skin: '',
    is_public: true,
    state: 'active',
    moderation_reason: '',
    moderated_at: '',
    deleted_at: '',
    deleted_by: '',
    created_at: String(n.created_at || ''),
    updated_at: String(n.created_at || ''),
    // ⚠ 个人版没有评论/点赞 ⇒ 这三个计数恒为 0，组件照常渲染不报错
    comment_count: 0,
    like_count: 0,
    paragraph_comment_count: 0,
  } as unknown as Note
}

/** 边车项目 → `ProjectSummary`（个人版恒为"我的""已就绪"） */
export function toProjectSummary(raw: any, stats?: any): any {
  return {
    project_ref: String(raw.ref || ''),
    name: String(raw.name || ''),
    desc: '',
    is_public: true,
    owner: 'me',
    owner_display: '我',
    mine: true,
    /** ★ 个人版自己是作者 ⇒ 可写；真正的门槛在 parse_state（图不完整不给写）*/
    parse_state: String(raw.parse_state || 'none'),
    /** ★ 空白结构：没有源码目录，节点与连线全靠手补（`B184`）*/
    is_blank: !String(raw.root || '').trim(),
    parse_error: String(raw.parse_error || ''),
    /** ★★ 源码改动过：只用于弹一次提示，⛔ 不触发任何修复动作 */
    // ⚠ 个人版没有"排队/拉取"这些状态：有图就是 done
    status: String(raw.parsed_at ? 'done' : 'none'),
    progress: raw.parsed_at ? 100 : 0,
    // ⚠ 个人版的项目行里没有 node_count（那是 Django 侧聚合的）⇒ 用 stats 补
    node_count: Number(raw.node_count ?? stats?.nodes ?? 0),
    note_count: Number(
      raw.note_count ??
        Object.values(stats?.notesByKind || {}).reduce((a: number, b: any) => a + Number(b || 0), 0),
    ),
    created_at: String(raw.created_at || ''),
  }
}

// ---------------------------------------------------------------- 对外

// ★ 思考白板布局（存后端；pos/board/sizes 用卡片 localId 作 key，与历史 localStorage 形态一致）
/** 学习路径：给 AI 的候选节点 */
export interface ImitationMeta {
  id?: number
  project_id?: number
  /** 12 位十六进制，对外唯一标识 */
  ref: string
  node_vid: number
  no: number
  /** 用户起的名字（含后缀，如 main.go） */
  name: string
  /** imitations/<ref>.<ext> */
  rel_path: string
  lang: string
  size: number
  created_at?: string
  updated_at?: string
}

export interface LearningCandidate {
  vid: number
  kind: string
  name: string
  qname: string
  rel_path: string
  line: number
  /** ★ 后端 suggest_next() 返回的是 line_end（Python 侧统一 snake_case） */
  line_end: number
  signature?: string
  origin?: string
  lang?: string
  reach?: number
}


export interface BoardLayout {
  pos?: Record<number, { x: number; y: number }>
  board?: number[]
  sizes?: Record<number, { w: number; h: number }>
  canvas?: { w: number; h: number }
  /** ★ GET 响应里带出的元信息（存 SQLite board 表，不存 JSON） */
  name?: string
  id?: string
  vid?: number
  no?: number
  rel_path?: string
}

/** ★ 一块白板（挂在一个节点上；一个节点可以有多块，跟笔记一样） */
export interface BoardItem {
  /** 白板 id：12 位十六进制；对应 boards/<id>.json */
  id: string
  vid: number
  /** 人读编号（SQLite board.no，单调递增） */
  no?: number
  /** 白板自己的名字（存 SQLite board.name） */
  name?: string
  node_name?: string
  qname?: string
  rel_path?: string
  mtime: number
}

/**
 * ★★ 流式请求（NDJSON：每行一个事件）
 *
 * 用于 AI 生成 —— 模型要几秒到几十秒才出完，不流式界面就像卡死。
 * 事件：`{event:'delta',text}` / `{event:'usage',in,out}` /
 *       `{event:'error',message}` / `{event:'closed'}`
 *
 * ⚠ 不是 `call()` 那种「一次拿到完整 JSON」：这里逐行回调，
 *   `closed` 才结束；`error` 直接抛给调用方。
 */
export async function streamCall(
  path: string,
  body: unknown,
  onEvent: (evt: Record<string, unknown> & { event: string }) => void,
  signal?: AbortSignal,
): Promise<void> {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal,
  })
  if (!r.ok || !r.body) throw new Error(`请求失败（${r.status}）`)

  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx = 0
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let evt: Record<string, unknown> & { event: string }
      try {
        evt = JSON.parse(line)
      } catch {
        continue
      }
      onEvent(evt)
      if (evt.event === 'closed') return
      if (evt.event === 'error') throw new Error(String(evt.message || '生成失败'))
    }
  }
}

/** AI 服务商（配置页用；`api_key` 永远只返回打码串） */
export interface AiProvider {
  id: string
  label: string
  base_url: string
  model: string
  /** 内置候选模型（没填 Key 拉不到列表时也有得选） */
  models: string[]
  needs_key: boolean
  has_key: boolean
  key_masked: string
}

export interface AiConfig {
  active: string
  items: AiProvider[]
  path: string
}

export const personalApi = {
  // ---------------------------------------------------------------- AI 配置
  /** 读 AI 配置（⛔ 不含 key 明文） */
  aiConfig: () => get<AiConfig>('/api/ai/config/'),
  /** 存 AI 配置；`api_key` 留空表示不改 */
  aiSaveConfig: (patch: {
    active?: string
    providers?: Record<string, { model?: string; api_key?: string; base_url?: string }>
  }) => post<AiConfig>('/api/ai/config/', patch),
  /** 连通性测试（本地没装 Ollama 会给出 `ollama serve` 提示） */
  /** 拉该服务商的模型列表（`GET {base}/models`）；失败时 models 为空，仍可手输 */
  aiModels: (provider: string) =>
    post<{ ok: boolean; models: string[]; detail: string }>('/api/ai/models/', { provider }),
  aiProbe: (provider: string) =>
    post<{ ok: boolean; provider: string; detail: string; latency_ms: number }>(
      '/api/ai/probe/',
      { provider },
    ),
  // ---- 项目
  listProjects: () => get<{ items: any[] }>('/api/projects/'),

  createProject: (path: string, name: string) =>
    post<{ project: any }>('/api/projects/', { path, name }),

  getProject: async (ref: string) => {
    const d = await get<{ project: any; stats: any }>(`/api/projects/${encodeURIComponent(ref)}/`)
    return toProjectSummary(d.project, d.stats)
  },

  /** ★★ 行内补全：给「正在写的半句」续写十几到三十字（非流式） */
  /**
   * ★ 行内补全。`signal` 用来**取消上一次还没回来的请求** ——
   *   用户继续打字时旧补全已经没意义，⛔ 不该占着通道也不该显示。
   */
  aiComplete: (
    ref: string,
    body: { vid: number; before: string; doc?: string; kind?: string },
    signal?: AbortSignal,
  ) =>
    post<{ text: string }>(
      `/api/projects/${encodeURIComponent(ref)}/nodes/${body.vid}/ai/complete/`,
      body,
      signal,
    ),

  /** ★★ 根据正文起标题（AI 不可用时前端沿用「正文前几字」） */
  aiTitle: (ref: string, body: { body: string; kind?: string }) =>
    post<{ title: string }>(
      `/api/projects/${encodeURIComponent(ref)}/ai/title/`,
      body,
    ),

  /** ★★ 停止正在进行的 AI 回答（真断后端 LLM 连接） */
    /** 学习路径：从候选里挑下一个该学的节点 */
    aiRecommend: (
      ref: string,
      body: { vid: number | null; direction?: 'down' | 'up'; learned: Array<{ vid: number; name?: string; summary?: string }> },
    ) => post<{ vid: number | null; reason: string; name?: string; qname?: string }>(
      `/api/projects/${encodeURIComponent(ref)}/ai/recommend/`, body,
    ),

    /** 学习路径：给小结打分 */
    aiScoreSummary: (
      ref: string,
      body: { body: string; vid?: number },
    ) => post<{
      score: number
      level: 'solid' | 'pass' | 'weak'
      label: string
      comment: string
      evidence: Record<string, boolean>
    }>(`/api/projects/${encodeURIComponent(ref)}/ai/score/`, body),


    cancelAi: (ref: string, vid: number, token: string) =>
      post<{ cancelled: boolean }>(
        `/api/projects/${encodeURIComponent(ref)}/nodes/${vid}/ai/cancel/`,
        { token },
      ),

    /** 知识点：读取与标注（存 Code.concepts，最多约100字） */
    getConcepts: (ref: string, vid: number) =>
      get<{ vid: number; concepts: string }>(
        `/api/projects/${encodeURIComponent(ref)}/concepts/?vid=${vid}`,
      ),
    annotateConcepts: (ref: string, vid: number) =>
      post<{ vid: number; concepts: string }>(
        `/api/projects/${encodeURIComponent(ref)}/concepts/`, { vid },
      ),


    /** 出题：读取与保存（存 Code.quiz；AI 调用走 useAiChat，这里只管存取） */
    getQuiz: (ref: string, vid: number) =>
      get<{ vid: number; quiz: string }>(
        `/api/projects/${encodeURIComponent(ref)}/quiz/?vid=${vid}`,
      ),
    saveQuiz: (ref: string, vid: number, quiz: string) =>
      post<{ vid: number; saved: boolean }>(
        `/api/projects/${encodeURIComponent(ref)}/quiz/`, { vid, quiz },
      ),

    /**
     * ★ 仿写：文件在 `<数据目录>/imitations/<ref>.<ext>`，这里是存取接口。
     *   编号由后端分配（永不复用），所以同名文件不会互相覆盖。
     */
    listImitations: (ref: string, vid = 0) =>
      get<{ items: ImitationMeta[] }>(
        `/api/projects/${encodeURIComponent(ref)}/nodes/${vid}/imitations/`,
      ),
    readImitation: (projectRef: string, vid: number, imitationRef: string) =>
      get<ImitationMeta & { text: string }>(
        `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/imitations/${imitationRef}/`,
      ),
    createImitation: (ref: string, vid: number, name: string) =>
      post<ImitationMeta>(
        `/api/projects/${encodeURIComponent(ref)}/nodes/${vid}/imitations/`,
        { vid, name },
      ),
    saveImitation: (projectRef: string, vid: number, imitationRef: string, text: string) =>
      post<{ ref: string; saved: boolean; size: number }>(
        `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/imitations/${imitationRef}/`,
        { text },
      ),
    deleteImitation: (projectRef: string, vid: number, imitationRef: string) =>
      del<{ ref: string; deleted: boolean }>(
        `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/imitations/${imitationRef}/`,
      ),
    /** ★ 重命名：编号不变，只换后半段（同节点内不允许重名） */
    renameImitation: (projectRef: string, vid: number, imitationRef: string, name: string) =>
      post<ImitationMeta>(
        `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/imitations/${imitationRef}/`,
        { name },
      ),


  /** ★★ 问答历史（JSON，挂在节点上；见 sidecar/qa.py） */
  /** ★ scope: main=问答 tab / challenge=节点浮窗（两份历史互不读写） */
  qaList: (ref: string, vid: number, scope: 'main' | 'challenge' = 'main') =>
    get<{ vid: number; items: { id: string; q: string; a: string; at: string; model: string }[] }>(
      `/api/projects/${encodeURIComponent(ref)}/nodes/${vid}/qa/?scope=${scope}`,
    ),
  qaAppend: (
    ref: string,
    body: {
      /** ★ 前端生成的 id（OpenWebUI 风格）：流式期间消息已在列表里，后端照用 */
      id: string
      vid: number
      q: string
      a: string
      model?: string
      tokens_in?: number
      tokens_out?: number
      /** 本次耗时（毫秒），用于算 tok/s */
      ms?: number
      /** ★ 思考过程（DeepSeek reasoning_content），存下来供回看 */
      think?: string
      /** ★ 工具调用轨迹：调了什么、回来多少 */
      trace?: { name: string; chars: number; lines: number }[]
      /** ★★ 有序步骤：思考与工具调用按发生顺序交错 */
      steps?: {
        kind: 'think' | 'tool'
        text?: string
        name?: string
        chars?: number
        lines?: number
      }[]
      /** ★ 完整用量明细：输入/输出拆分、缓存命中、思考 token */
      usage?: {
        total?: number
        hit?: number
        miss?: number
        write?: number
        think?: number
        response?: number
      }
      /** ★ 两份历史：main=问答 tab / challenge=浮窗挑战 */
      scope?: 'main' | 'challenge'
    },
  ) =>
    post<{ vid: number; items: { id: string; q: string; a: string; at: string; model: string }[] }>(
      `/api/projects/${encodeURIComponent(ref)}/nodes/${body.vid}/qa/`,
      body,
    ),
  /** ★ 删一条（「重新回答」前先删旧的） */
  qaRemove: (ref: string, vid: number, id: string, scope: 'main' | 'challenge' = 'main') =>
    del<{ vid: number; items: unknown[] }>(
      `/api/projects/${encodeURIComponent(ref)}/nodes/${vid}/qa/?id=${encodeURIComponent(id)}&scope=${scope}`,
    ),
  qaClear: (ref: string, vid: number, scope: 'main' | 'challenge' = 'main') =>
    del<{ vid: number; items: unknown[] }>(
      `/api/projects/${encodeURIComponent(ref)}/nodes/${vid}/qa/?scope=${scope}`,
    ),

  /** ★ 解析代码目录 → 图（个人版唯一的重活） */
  parseProject: (ref: string) =>
    post<{ stats: any; project: any }>(`/api/projects/${encodeURIComponent(ref)}/parse`),

  // ---- 节点
  graphNodes: async (ref: string, limit: number, offset: number) => {
    const d = await get<{ total: number; items: any[] }>(
      `/api/projects/${encodeURIComponent(ref)}/nodes/?limit=${limit}&offset=${offset}`,
    )
    return { total: Number(d.total || 0), items: (d.items || []).map(toGraphNode) }
  },

  /** ★★ 整张图（个人版一次给全，不走分页）⚠ */
  fullGraph: async (ref: string) => {
    const d = await get<{ rev: number; nodes: any[]; edges: any[] }>(
      `/api/projects/${encodeURIComponent(ref)}/graph/`,
    )
    const nodes = (d.nodes || []).map(toGraphNode)
    const edges = (d.edges || []).map((e) => ({
      // ★ G6 v5 的 id 本来就是 string；统一 String() 只防旧代码用 Number()
      //    把 "901-902" 转成 NaN（那会 Edge already exists: NaN 白屏）。
      //    /graph/ 给聚合后的数字渲染序号；/edges/ 才用 "src-dst-kind-line"。
      id: String(e.id),
      from: Number(e.from),
      to: Number(e.to),
      type: String(e.type || ''),
      // ★ 调用点行号（"这一行调了它"）
      line: Number(e.line || 0) || null,
      origin: String(e.origin || 'parsed'),
      confidence: 'syntax',
      // ★ 图上画的是聚合后的一条线，details 是底下全部原始边（hover 浮窗用）
      details: (e.details || []).map((x: any) => ({
        from: Number(x.from), to: Number(x.to), type: String(x.type || ''),
        origin: String(x.origin || 'parsed'), line: Number(x.line || 0),
      })),
      count: Number(e.count || 1),
    }))
    return { rev: Number(d.rev || 0), nodes, edges }
  },

  /** ★★ 执行流：某节点所在的调用链（入口 → … → 终点），后端现算、不存库 */
  graphFlows: (ref: string, vid: number) =>
    get<{ items: { id: string; steps: number[]; length: number }[]; total: number }>(
      `/api/projects/${encodeURIComponent(ref)}/graph/flows/?vid=${vid}`,
    ),
    /** ★★ 社区聚类：按关系把节点聚成「一伙的」，后端现算、不存库 */
    graphCommunities: (ref: string) =>
      get<{
        items: {
          id: string
          label: string
          keywords: string[]
          size: number
          cohesion: number
          nodes: number[]
        }[]
        total: number
      }>(`/api/projects/${encodeURIComponent(ref)}/graph/communities/`),


  /** ★ 结构体/类的字段（只在详情面板显示，⛔ 不进图） */
  nodeFields: async (ref: string, vid: number) => {
    const d = await get<{ items: { name: string; type_text: string; line: number }[] }>(
      `/api/projects/${encodeURIComponent(ref)}/fields/?vid=${vid}`,
    )
    return d.items || []
  },

  // ---- 笔记
  notes: async (
    ref: string,
    opts: { kind?: string; limit?: number; offset?: number } = {},
    vid = 0, // 0 = 全项目；节点相关请求必须传真实 vid
  ) => {
    const q = new URLSearchParams()
    if (opts.kind) q.set('kind', opts.kind)
    const qs = q.toString()
    const d = await get<{ items: any[] }>(
      `/api/projects/${encodeURIComponent(ref)}/nodes/${vid}/notes/${qs ? '?' + qs : ''}`,
    )
    // ⚠ 列表里没有正文（正文在单独文件里）⇒ body 留空，组件需要正文时会再取一次
    return (d.items || []).map((n) => toNote(n, ''))
  },

  note: async (projectRef: string, noteRef: string, vid = 0) => {
    const d = await get<{ note: any; body: string }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/notes/${encodeURIComponent(noteRef)}/`,
    )
    return { note: toNote(d.note, d.body), body: d.body }
  },

  createNote: async (
    projectRef: string,
    body: {
      node_vid: number
      kind: NoteKind
      title?: string
      body: string
      /** ★ 深入自哪张卡（全局 id） */
      parent?: string
    },
  ) => {
    const d = await post<{ note: any }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${body.node_vid}/notes/`,
      {
        node_vid: body.node_vid,
        kind: body.kind,
        title: body.title || '',
        body: body.body,
        parent: body.parent || '',
      },
    )
    return { note: toNote(d.note, body.body), body: body.body }
  },

  updateNote: async (
    projectRef: string,
    noteRef: string,
    patchBody: { body?: string; title?: string; kind?: string; node_vid?: number },
    vid = 0,
  ) => {
    const d = await patch<{ note: any }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/notes/${encodeURIComponent(noteRef)}/`,
      patchBody,
    )
    return { note: toNote(d.note, patchBody.body || ''), body: patchBody.body || '' }
  },

  deleteNote: (projectRef: string, noteRef: string, vid = 0) =>
    del<{ deleted: string }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/notes/${encodeURIComponent(noteRef)}/`,
    ),

  // ---- 代码展示（见 sidecar/source.py）
  /** ★ 列项目根下**全部**文件与目录（⛔ 不按 .gitignore 过滤）*/
  fileTree: (ref: string) =>
    get<FileTreeData>(`/api/projects/${encodeURIComponent(ref)}/tree/`),

  /** ★ 读一个文件的源码（只在项目根内、只认 UTF-8、≤512KB） */
  readSource: (ref: string, path: string) =>
    get<SourceFile>(
      `/api/projects/${encodeURIComponent(ref)}/source/?path=${encodeURIComponent(path)}`,
    ),

  // ---- 卡片盒（D139）：全局关系表、跨项目 ----

  /** 搜**已写好**的笔记（参见的候选；复用现成 /api/search/）。
   *  ⛔ project 给定时只搜该项目（思考白板用，不跨项目） */
  searchCards: (
    q: string,
    project?: string,
    kind?: string,
    target?: 'note' | 'node',
    ) =>
    get<{ notes: CardSearchHit[]; nodes: NodeSearchHit[] }>(
      `/api/search/?q=${encodeURIComponent(q)}${project ? `&project=${encodeURIComponent(project)}` : ''}${kind ? `&kind=${encodeURIComponent(kind)}` : ''}${target ? `&target=${encodeURIComponent(target)}` : ''}`,
    ),

  /** 链信息；传 ids 时只返回与这批卡相连的子集 */
  cardLinks: (ids: string[] = []) =>
    get<{ links: Record<string, CardLink>; related: string[] }>(
      `/api/cards/links/${ids.length ? `?ids=${encodeURIComponent(ids.join(','))}` : ''}`,
    ),

  /** 按全局 id 批量取卡片元信息（白板显示跨节点 / 跨项目的卡） */
  cardInfo: (ids: string[]) =>
    get<{ cards: Record<string, CardInfo> }>(
      `/api/cards/?ids=${encodeURIComponent(ids.join(','))}`,
    ),

  /** 挂 / 改 / 断「深入」；parent 传 null 即断链 */
  setParent: (child: string, parent: string | null) =>
    post<CardLink>('/api/cards/parent/', { child, parent: parent || '' }),

  /** 挂一条引用（双向可见） */
  addReference: (a: string, b: string) =>
    post<{ a: string; b: string }>('/api/cards/reference/', { a, b }),

  /** 去一条引用（双向都清） */
  removeReference: (a: string, b: string) =>
    del<{ a: string; b: string }>(
      `/api/cards/reference/?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`,
    ),

  // ★★★ 思考白板（存后端；按**白板 id** 读写，一个节点可挂多块）
  board: (projectRef: string, vid: number, boardId: string) =>
    get<BoardLayout | null>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/boards/${encodeURIComponent(boardId)}/`,
    ),
  saveBoard: (projectRef: string, vid: number, boardId: string, layout: BoardLayout) =>
    put(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/boards/${encodeURIComponent(boardId)}/`,
      { layout },
    ),
  /** ★ 只改白板元信息（SQLite board 表），不碰 JSON 布局 */
  renameBoard: (projectRef: string, vid: number, boardId: string, name: string) =>
    patch<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/boards/${encodeURIComponent(boardId)}/`,
      { name },
    ),


  /** ★ 新建一块空白白板，挂到指定节点（跟「新建笔记」一样） */
  newBoard: (projectRef: string, vid: number) =>
    post<{ item: BoardItem }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/boards/`,
      { node_vid: vid },
    ),

  /** ★ 删除一块白板（思考模式列表里的 ×） */
  deleteBoard: (projectRef: string, vid: number, boardId: string) =>
    del<{ deleted: string }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/boards/${encodeURIComponent(boardId)}/`,
    ),

  /** ★ 项目里的白板列表（思考模式面板按 vid 过滤；节点名后端已补） */
  listBoards: (projectRef: string, vid = 0) =>
    get<{ items: BoardItem[] }>(
      `/api/projects/${encodeURIComponent(projectRef)}/nodes/${vid}/boards/`,
    ),
}
