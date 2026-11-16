/** 项目图标（TK-84）：图标库键名 + 搜索关键词（中英文）、预设底色、默认图标生成与配置校验。纯函数，主进程与界面共用。 */

/** 图标库图标（旧数据没有 kind，视为 library）。 */
export interface LibraryIcon {
  kind?: 'library'
  /** 图标库中的键（见 ICON_LIBRARY） */
  name: string
  /** 预设底色（ICON_COLORS 之一） */
  color: string
}

/** 项目仓库中的图片文件（TK-99）：path 为相对仓库根目录的路径（正斜杠）。 */
export interface FileIcon {
  kind: 'file'
  path: string
}

export type ProjectIcon = LibraryIcon | FileIcon

/** 读取仓库图标文件的结果：成功返回 data URL，失败给出原因。 */
export type IconDataResult = { ok: true; dataUrl: string } | { ok: false; reason: string }

export const isFileIcon = (i: ProjectIcon | undefined): i is FileIcon => i?.kind === 'file'

/** 允许作为图标的文件格式与大小上限。 */
export const ICON_FILE_EXTS: readonly string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'icns']
export const ICON_FILE_MAX_BYTES = 2 * 1024 * 1024

export const iconFileExt = (p: string): string => (/\.([A-Za-z0-9]+)$/.exec(p)?.[1] ?? '').toLowerCase()

/**
 * 仓库内相对路径的纯字符串校验（不碰文件系统）：非空、不超长、没有 NUL、不是绝对路径（含 Windows 盘符 / UNC）、
 * 规范化后不含 `..` 越界、扩展名在允许列表内。合法返回规范化路径（正斜杠，去掉 `./`），否则返回 undefined 与原因。
 */
export function validateIconPath(raw: string): { path: string; error?: undefined } | { path?: undefined; error: string } {
  const s = raw.trim()
  if (s === '') return { error: '路径不能为空' }
  if (s.length > 500) return { error: '路径过长' }
  if (s.includes('\0')) return { error: '路径含非法字符' }
  if (s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:/.test(s)) return { error: '必须是相对于仓库根目录的相对路径' }
  const parts: string[] = []
  for (const seg of s.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) return { error: '路径不能越出仓库目录' }
      parts.pop()
    } else parts.push(seg)
  }
  if (parts.length === 0) return { error: '路径不能为空' }
  const path = parts.join('/')
  const base = parts[parts.length - 1]
  if (base.slice(0, base.lastIndexOf('.')) === '') return { error: '文件名不合法' }
  if (!ICON_FILE_EXTS.includes(iconFileExt(path))) return { error: `不支持的格式，只支持 ${ICON_FILE_EXTS.join(' / ')}` }
  return { path }
}

export interface IconEntry {
  name: string
  /** 空格分隔的中英文关键词，供选择器搜索 */
  keywords: string
}

/** 精选图标（lucide-react，ISC 许可）；渲染端 projectIcons.ts 只打包这些。 */
export const ICON_LIBRARY: readonly IconEntry[] = [
  { name: 'Sailboat', keywords: '帆船 船 航海 sailboat ship sail' },
  { name: 'Rocket', keywords: '火箭 发射 rocket launch' },
  { name: 'Box', keywords: '立方体 盒子 box cube' },
  { name: 'Boxes', keywords: '多个盒子 模块 boxes modules' },
  { name: 'Database', keywords: '数据库 存储 database storage' },
  { name: 'Zap', keywords: '闪电 快 zap bolt lightning' },
  { name: 'Leaf', keywords: '树叶 绿色 leaf green eco' },
  { name: 'Cog', keywords: '齿轮 设置 cog gear settings' },
  { name: 'Globe', keywords: '地球 全球 globe world web' },
  { name: 'Shield', keywords: '盾牌 安全 shield security' },
  { name: 'Terminal', keywords: '终端 命令行 terminal cli console' },
  { name: 'ChartColumn', keywords: '图表 柱状 chart bar analytics' },
  { name: 'ChartLine', keywords: '折线 趋势 line chart trend' },
  { name: 'BookOpen', keywords: '书本 文档 book docs read' },
  { name: 'Anchor', keywords: '锚 anchor' },
  { name: 'Compass', keywords: '指南针 方向 compass' },
  { name: 'Flag', keywords: '旗帜 里程碑 flag milestone' },
  { name: 'Flame', keywords: '火焰 热门 flame fire hot' },
  { name: 'Star', keywords: '星星 收藏 star favorite' },
  { name: 'Heart', keywords: '爱心 heart love' },
  { name: 'Cloud', keywords: '云 cloud' },
  { name: 'Cpu', keywords: '芯片 处理器 cpu chip' },
  { name: 'Code', keywords: '代码 code dev' },
  { name: 'Bug', keywords: '虫子 缺陷 bug debug' },
  { name: 'Wrench', keywords: '扳手 工具 wrench tool' },
  { name: 'Hammer', keywords: '锤子 构建 hammer build' },
  { name: 'Lightbulb', keywords: '灯泡 想法 lightbulb idea' },
  { name: 'Key', keywords: '钥匙 密钥 key' },
  { name: 'Lock', keywords: '锁 lock' },
  { name: 'Mail', keywords: '邮件 mail email' },
  { name: 'MessageSquare', keywords: '消息 聊天 message chat' },
  { name: 'Music', keywords: '音乐 music' },
  { name: 'Camera', keywords: '相机 camera photo' },
  { name: 'Image', keywords: '图片 image picture' },
  { name: 'Palette', keywords: '调色板 设计 palette design' },
  { name: 'Brush', keywords: '画笔 brush paint' },
  { name: 'PenTool', keywords: '钢笔 绘图 pen draw' },
  { name: 'Map', keywords: '地图 map' },
  { name: 'MapPin', keywords: '地点 定位 pin location' },
  { name: 'Mountain', keywords: '山 mountain' },
  { name: 'Sun', keywords: '太阳 sun' },
  { name: 'Moon', keywords: '月亮 moon night' },
  { name: 'Snowflake', keywords: '雪花 snowflake cold' },
  { name: 'Waves', keywords: '波浪 waves sea' },
  { name: 'Trees', keywords: '树木 森林 trees forest' },
  { name: 'Bird', keywords: '小鸟 bird' },
  { name: 'Cat', keywords: '猫 cat' },
  { name: 'Dog', keywords: '狗 dog' },
  { name: 'Fish', keywords: '鱼 fish' },
  { name: 'Rabbit', keywords: '兔子 rabbit' },
  { name: 'Gem', keywords: '宝石 gem diamond' },
  { name: 'Crown', keywords: '皇冠 crown king' },
  { name: 'Trophy', keywords: '奖杯 trophy win' },
  { name: 'Target', keywords: '靶心 目标 target goal' },
  { name: 'Atom', keywords: '原子 atom science' },
  { name: 'FlaskConical', keywords: '烧瓶 实验 flask lab experiment' },
  { name: 'Microscope', keywords: '显微镜 microscope' },
  { name: 'Telescope', keywords: '望远镜 telescope' },
  { name: 'Satellite', keywords: '卫星 satellite' },
  { name: 'Plane', keywords: '飞机 plane flight' },
  { name: 'Car', keywords: '汽车 car' },
  { name: 'Train', keywords: '火车 train' },
  { name: 'Package', keywords: '包裹 包 package' },
  { name: 'Truck', keywords: '卡车 truck delivery' },
  { name: 'Store', keywords: '商店 store shop' },
  { name: 'ShoppingCart', keywords: '购物车 cart shopping' },
  { name: 'Wallet', keywords: '钱包 wallet' },
  { name: 'Coins', keywords: '硬币 成本 coins cost money' },
  { name: 'Building', keywords: '大楼 building company' },
  { name: 'Factory', keywords: '工厂 factory' },
  { name: 'Server', keywords: '服务器 server' },
  { name: 'Network', keywords: '网络 network' },
  { name: 'Workflow', keywords: '工作流 workflow flow' },
  { name: 'GitBranch', keywords: '分支 git branch' },
  { name: 'Layers', keywords: '图层 layers stack' },
  { name: 'Puzzle', keywords: '拼图 puzzle plugin' },
  { name: 'Sparkles', keywords: '闪光 sparkles ai magic' },
  { name: 'Gamepad2', keywords: '游戏 手柄 game gamepad' },
  { name: 'Film', keywords: '电影 film video' },
  { name: 'Headphones', keywords: '耳机 headphones audio' },
  { name: 'GraduationCap', keywords: '毕业帽 学习 education learn' },
  { name: 'Briefcase', keywords: '公文包 工作 briefcase work' },
  { name: 'Calendar', keywords: '日历 calendar' },
  { name: 'Bell', keywords: '铃铛 通知 bell notify' }
]

/** 8 种预设底色：图标为白色，深浅主题下对比度都足够。 */
export const ICON_COLORS: readonly string[] = ['#3b6fd8', '#2f9e6e', '#d97b2a', '#c8473f', '#8a5ad6', '#1f9aa8', '#b8892a', '#cf4f94']

const NAMES: ReadonlySet<string> = new Set(ICON_LIBRARY.map((i) => i.name))

export const isIconName = (name: string): boolean => NAMES.has(name)

/** 稳定的字符串哈希（FNV-1a 32 位）。 */
export function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** 按 slug 哈希得到的默认底色：同一 slug 永远同色，不同项目大概率不同色。 */
export const defaultColorOf = (slug: string): string => ICON_COLORS[hashString(slug) % ICON_COLORS.length]

/** 默认图标的字母：项目名第一个字母 / 汉字（大写）；名称为空时取 slug 首字符；都没有为 ?。 */
export function defaultLetterOf(name: string, slug: string): string {
  const first = [...(name.trim() || slug.trim())][0]
  return first ? first.toUpperCase() : '?'
}

/** 选择器搜索：空串返回全部；按空白拆词，每个词都要命中名称或关键词（不区分大小写）。 */
export function filterIcons(query: string, library: readonly IconEntry[] = ICON_LIBRARY): IconEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [...library]
  return library.filter((i) => {
    const hay = `${i.name} ${i.keywords}`.toLowerCase()
    return terms.every((t) => hay.includes(t))
  })
}

export interface NormalizedIcon {
  icon?: ProjectIcon
  /** 配置不合法被回退时的说明（调用方记 warn） */
  warn?: string
}

/**
 * 校验项目配置里的 icon：未知图标名 / 不在预设里的颜色 / 不合法的仓库文件路径一律视为无效，回退到默认图标（返回 undefined 并给出 warn）；
 * 缺省（undefined / null）不算错误。兼容旧数据：没有 kind 的视为图标库图标。
 */
export function normalizeIcon(raw: unknown): NormalizedIcon {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return { warn: 'icon 必须是对象，已回退到默认图标' }
  const o = raw as Record<string, unknown>
  if (o['kind'] === 'file') {
    if (typeof o['path'] !== 'string') return { warn: '仓库文件图标缺少 path，已回退到默认图标' }
    const v = validateIconPath(o['path'])
    return v.error === undefined ? { icon: { kind: 'file', path: v.path } } : { warn: `图标文件路径不合法（${v.error}），已回退到默认图标` }
  }
  if (o['kind'] !== undefined && o['kind'] !== 'library') return { warn: `未知的图标类型 ${String(o['kind'])}，已回退到默认图标` }
  const { name, color } = o
  if (typeof name !== 'string' || !isIconName(name)) return { warn: `未知的图标名 ${String(name)}，已回退到默认图标` }
  if (typeof color !== 'string' || !ICON_COLORS.includes(color)) return { warn: `不支持的图标颜色 ${String(color)}，已回退到默认图标` }
  return { icon: { name, color } }
}
