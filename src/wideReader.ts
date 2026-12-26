import { renderReviews } from './readerComments'
import { requestReviews, type ReviewTarget } from './api/readerComments'
import { watch } from 'vue'
import type { Book, ChapterItem } from './types'
import { DEFAULT_SETTINGS, flushSettings, settings } from './settings'
import wideReaderCss from './assets/wideReader.css?raw'
import { bindFootnoteInteraction } from './utils/footnote'
import {
    ChapterEndNavigationIntent,
    createReaderChapterUrl,
    replaceReaderChapter,
} from './wideReaderNavigation'
import { getDetailedUserInfo, userState } from './api/user'
import { openSettings } from './settingsPanel'
import type { WideReaderFont, WideReaderTheme } from './wideReaderPreferences'
import {
    WheelPageTurnController,
    shouldHandlePageTurnKey,
    shouldTurnPageForWheel,
} from './wideReaderInteraction'
import {
    ChapterColumnHistory,
    buildColumnPageMap,
    calculateChapterBreakFill,
    calculateCurrentSpreads,
    calculateInitialColumnOffset,
    calculateSpreadOffset,
    countVisibleChapterPages,
    resolveMeasuredSpread,
    type ColumnPageMeta,
    type SpreadRestoreMode,
} from './wideReaderPaging'

/** 分页阅读器同步时需要的章节快照。 */
export interface WideReaderSnapshot {
    itemId: string
    title: string
    bookId?: string
    book: Book | null
    source: HTMLElement
    comic: boolean
    continuation?: WideReaderContinuation | null
    resumeOffset?: number
    resumePosition?: SavedPosition
}

/** 已提前加载、可与当前章末页并排展示的下一章快照。 */
export interface WideReaderContinuation {
    itemId: string
    title: string
    source: HTMLElement
}

/** 阅读器一次布局测量得到的分页几何信息。 */
interface WideReaderLayout {
    columnsPerSpread: 1 | 2
    totalSpreads: number
    spreadStep: number
    columnStep: number
    pageMap: ColumnPageMeta[]
    terminalColumn: number | null
}

/** 当前分页阅读器运行时持有的 DOM 和事件清理函数。 */
interface WideReaderRuntime {
    root: HTMLElement
    frame: HTMLElement
    article: HTMLElement
    pageLabels: [HTMLOutputElement, HTMLOutputElement]
    snapshot: WideReaderSnapshot
    anchor?: SavedPosition | null
    spread: number
    columnOffset: number
    /** 反向切章期间持续锁定上一章末屏，直到预取内容完成最终测量。 */
    openAtEnd: boolean
    layout: WideReaderLayout
    cleanup: Array<() => void>
}

/** 分页阅读器固定控制按钮的集合。 */
interface WideReaderControls {
    directoryButton: HTMLButtonElement
    settingsButton: HTMLButtonElement
    accountButton: HTMLButtonElement
    exitButton: HTMLButtonElement
    leftButton: HTMLButtonElement
    rightButton: HTMLButtonElement
    previousChapterButton: HTMLButtonElement
    nextChapterButton: HTMLButtonElement
}

/** 保存在油猴存储中的章节内位置。 */
interface SavedPosition {
    blockIndex: number
}

const ROOT_ID = 'fqa-wide-reader-root'
const ENTRY_ID = 'fqa-wide-reader-entry'
const POSITION_PREFIX = 'wide-reader-position:'
const PREVIEW_PREFIX = 'fqa-wide-reader-previewed-pages:'
let runtime: WideReaderRuntime | null = null
let lastSnapshot: WideReaderSnapshot | null = null
let styleInjected = false
let previousDocumentOverflow: string | null = null
/** 跨章节复用同一滚轮控制器，避免切章后将惯性尾部识别成第二次翻页。 */
const wheelPageTurnController = new WheelPageTurnController()
/** 跨重复挂载保存反向切章目标，避免页面二次初始化消费一次性标记。 */
const columnHistory = new ChapterColumnHistory()
const chapterEndNavigationIntent = new ChapterEndNavigationIntent()

/**
 * 将助手已经解锁并净化的正文同步到沉浸式分页层。
 * 漫画章节继续使用原助手的纵向阅读方式，避免破坏图片解密与懒加载。
 */
export function syncWideReader(snapshot: WideReaderSnapshot): void {
    lastSnapshot = snapshot
    if (!settings.wideReaderActive || snapshot.comic) {
        removeWideReaderEntry()
        unmountWideReader()
        if (!snapshot.comic) showWideReaderEntry()
        return
    }
    mountWideReader(snapshot)
}

/**
 * 将下一章或终章尾页附加到仍处于活动状态的当前章节。
 * 异步预取返回较晚时会核对章节编号，避免污染已经切换后的阅读器。
 */
export function syncWideReaderContinuation(
    currentItemId: string,
    continuation: WideReaderContinuation | null,
): void {
    if (lastSnapshot?.itemId !== currentItemId) return
    lastSnapshot.continuation = continuation
    if (!runtime || runtime.snapshot !== lastSnapshot) return
    runtime.article.querySelectorAll('.fqa-wide-continuation').forEach((element) => element.remove())
    if (continuation) {
        appendChapter(runtime.article, continuation.itemId, continuation.title, continuation.source, true, runtime.snapshot.bookId || runtime.snapshot.book?.book_id)
    } else {
        appendTerminalPage(runtime.article)
    }
    bindFootnoteInteraction(runtime.article)
    // 追加内容不会改变当前章已有栏位，直接保持屏序号可避免重复块编号造成整屏回退。
    measureAndRestore(runtime, undefined, 'spread')
}

/** 在异步获取新章节期间保留当前分页层，避免短暂露出原网页排版。 */
export function beginWideReaderTransition(): void {
    if (!runtime) return
    runtime.root.dataset.loading = 'true'
    runtime.root.setAttribute('aria-busy', 'true')
}

/** 在章节获取失败时解除加载状态，并在当前分页层提示错误。 */
export function failWideReaderTransition(): void {
    if (!runtime) return
    runtime.root.removeAttribute('data-loading')
    runtime.root.removeAttribute('aria-busy')
    runtime.pageLabels[0].textContent = '章节加载失败，请重试'
}

/** 离开阅读页时清理分页层、恢复入口和章节快照。 */
export function leaveWideReaderPage(): void {
    lastSnapshot = null
    columnHistory.clear()
    chapterEndNavigationIntent.clear()
    removeWideReaderEntry()
    unmountWideReader()
}

/** 退出当前分页层并恢复网页滚动。 */
export function unmountWideReader(): void {
    if (!runtime) return
    if (runtime.layout.columnsPerSpread === 2) runtime.snapshot.resumeOffset = runtime.columnOffset
    runtime.snapshot.resumePosition = runtime.anchor ?? undefined
    stopBubbles()
    runtime.cleanup.forEach((dispose) => dispose())
    runtime.root.remove()
    runtime = null
    if (previousDocumentOverflow === null) document.documentElement.style.removeProperty('overflow')
    else document.documentElement.style.overflow = previousDocumentOverflow
    previousDocumentOverflow = null
}

/** 注入一次经过作用域隔离的分页样式。 */
function ensureWideReaderStyle(): void {
    if (styleInjected) return
    GM_addStyle(wideReaderCss)
    styleInjected = true
}

/** 创建并挂载一个新的分页阅读器实例。 */
function mountWideReader(snapshot: WideReaderSnapshot): void {
    unmountWideReader()
    removeWideReaderEntry()
    ensureWideReaderStyle()

    const root = document.createElement('main')
    root.id = ROOT_ID
    root.tabIndex = -1
    root.dataset.theme = settings.wideReaderTheme
    root.setAttribute('aria-label', '沉浸式分页阅读器')
    applyReaderVariables(root)

    const topSensor = createElement('div', 'fqa-wide-top-sensor')
    const topControls = createElement('header', 'fqa-wide-controls fqa-wide-top-controls')
    const directoryButton = createButton('目录', '打开目录')
    const settingsButton = createButton('显示', '打开显示设置')
    const accountButton = createAccountButton()
    const accountContainer = createElement('div', 'fqa-wide-account')
    accountContainer.append(accountButton)
    const title = createElement('span', 'fqa-wide-title')
    title.textContent = snapshot.book?.title || snapshot.title
    const exitButton = createButton('退出分页', '退出沉浸式分页阅读')
    exitButton.classList.add('fqa-wide-exit')
    topControls.append(directoryButton, settingsButton)
    const book = snapshot.bookId || snapshot.book?.book_id
    if (book) {
        const reviews = createButton('书评', '查看书评')
        reviews.onclick = () => openReviews(nextRuntime, { book })
        topControls.append(reviews)
    }
    topControls.append(title, accountContainer, exitButton)

    const leftButton = createButton('‹', '上一页')
    leftButton.className = 'fqa-wide-edge fqa-wide-edge-left'
    const rightButton = createButton('›', '下一页')
    rightButton.className = 'fqa-wide-edge fqa-wide-edge-right'

    const frame = createElement('div', 'fqa-wide-frame')
    const article = createElement('article', 'fqa-wide-article')
    article.setAttribute('aria-label', snapshot.title)
    appendChapter(article, snapshot.itemId, snapshot.title, snapshot.source, false, book)
    const next = snapshot.continuation
    if (next) appendChapter(article, next.itemId, next.title, next.source, true, book)
    else if (next === null) appendTerminalPage(article)
    // DOM 克隆不会复制事件监听器，因此在分页文章上重新绑定脚注交互。
    bindFootnoteInteraction(article)
    frame.append(article)

    const pageLabelContainer = createElement('div', 'fqa-wide-page-labels')
    const leftPageLabel = document.createElement('output')
    const rightPageLabel = document.createElement('output')
    pageLabelContainer.append(leftPageLabel, rightPageLabel)

    const bottomSensor = createElement('div', 'fqa-wide-bottom-sensor')
    const bottomControls = createElement('footer', 'fqa-wide-controls fqa-wide-bottom-controls')
    const previousChapterButton = createButton('‹ 上一章', '上一章')
    const chapterStatus = createElement('span', 'fqa-wide-title')
    chapterStatus.textContent = snapshot.title
    const nextChapterButton = createButton('下一章 ›', '下一章')
    bottomControls.append(previousChapterButton, chapterStatus, nextChapterButton)

    root.append(
        topSensor,
        topControls,
        leftButton,
        frame,
        rightButton,
        pageLabelContainer,
        bottomSensor,
        bottomControls,
    )
    document.body.append(root)
    previousDocumentOverflow = document.documentElement.style.overflow || null
    document.documentElement.style.overflow = 'hidden'

    // 兼容从旧版本更新后尚未完成的反向切章标记，并迁移到可跨重复挂载的运行时意图。
    if (sessionStorage.getItem('fqa-wide-reader-open-at-end') === snapshot.itemId) {
        chapterEndNavigationIntent.begin(snapshot.itemId)
        sessionStorage.removeItem('fqa-wide-reader-open-at-end')
    }
    const openAtEnd = chapterEndNavigationIntent.matches(snapshot.itemId)
    const nextRuntime: WideReaderRuntime = {
        root,
        frame,
        article,
        pageLabels: [leftPageLabel, rightPageLabel],
        snapshot,
        spread: 0,
        columnOffset: snapshot.resumeOffset ?? 0,
        anchor: snapshot.resumePosition,
        openAtEnd,
        layout: {
            columnsPerSpread: 2,
            totalSpreads: 1,
            spreadStep: 1,
            columnStep: 1,
            pageMap: [],
            terminalColumn: null,
        },
        cleanup: [],
    }
    runtime = nextRuntime

    bindReaderEvents(nextRuntime, {
        directoryButton,
        settingsButton,
        accountButton,
        exitButton,
        leftButton,
        rightButton,
        previousChapterButton,
        nextChapterButton,
    })
    requestAnimationFrame(() => {
        if (runtime !== nextRuntime) return
        measureAndRestore(nextRuntime, nextRuntime.anchor)
    })
}

/** 将来源正文复制到分页文章，并为语义位置保存标记稳定的块序号。 */
function appendChapterContent(article: HTMLElement, source: HTMLElement): void {
    const fragment = document.createDocumentFragment()
    const sourceArticle = source.querySelector<HTMLElement>(':scope > article')
    const children = [...(sourceArticle ?? source).children]
    children.forEach((child, index) => {
        const clone = child.cloneNode(true) as HTMLElement
        clone.dataset.blockIndex = String(index + 1)
        fragment.append(clone)
    })
    article.append(fragment)
}

/** 将章节标题和正文复制到多栏文章，并标记章节边界供逐栏页码测量。 */
function appendChapter(
    article: HTMLElement,
    itemId: string,
    title: string,
    source: HTMLElement,
    continuation: boolean,
    book?: string,
): void {
    if (continuation) {
        const chapterBreak = createElement('div', 'fqa-wide-chapter-break fqa-wide-continuation')
        chapterBreak.setAttribute('aria-hidden', 'true')
        article.append(chapterBreak)
    }
    const heading = document.createElement('h1')
    heading.textContent = title
    heading.dataset.blockIndex = '0'
    heading.dataset.chapterId = itemId
    heading.dataset.chapterTitle = title
    heading.className = continuation
        ? 'fqa-wide-chapter-heading fqa-wide-continuation'
        : 'fqa-wide-chapter-heading'
    article.append(heading)
    const startIndex = article.children.length
    appendChapterContent(article, source)

    if (book) registerParagraphs(article, startIndex, itemId, book)
    if (continuation) {
        for (let index = startIndex; index < article.children.length; index += 1) {
            const child = article.children.item(index)
            child?.classList.add('fqa-wide-continuation')
        }
    }
}

/** 在全书末尾追加一个独立、可翻到的完成页。 */
function appendTerminalPage(article: HTMLElement): void {
    const terminal = createElement('section', 'fqa-wide-terminal fqa-wide-continuation')
    terminal.dataset.terminalPage = 'true'
    const ornament = createElement('span', 'fqa-wide-terminal-ornament')
    ornament.textContent = '◇'
    const title = document.createElement('strong')
    title.textContent = '当前已是最后一章'
    const description = document.createElement('span')
    description.textContent = '感谢阅读，愿故事的余韵常在。'
    terminal.append(ornament, title, description)
    article.append(terminal)
}

/** 绑定分页、目录、设置和窗口变化事件。 */
function bindReaderEvents(
    current: WideReaderRuntime,
    controls: WideReaderControls,
): void {
    const turnEdge = (direction: 'previous' | 'next', event: MouseEvent) => {
        if (event.detail > 0) current.root.focus({ preventScroll: true })
        turnPage(current, direction)
    }
    const turnPrevious = (event: MouseEvent) => turnEdge('previous', event)
    const turnNext = (event: MouseEvent) => turnEdge('next', event)
    controls.leftButton.addEventListener('click', turnPrevious)
    controls.rightButton.addEventListener('click', turnNext)
    controls.previousChapterButton.addEventListener('click', () => navigateChapter(current, 'previous'))
    controls.nextChapterButton.addEventListener('click', () => navigateChapter(current, 'next'))
    controls.directoryButton.addEventListener('click', () => openDirectory(current))
    controls.settingsButton.addEventListener('click', () => openReaderSettings(current))
    controls.accountButton.addEventListener('click', () => void openAccountMenu(current, controls.accountButton))
    controls.exitButton.addEventListener('click', () => {
        settings.wideReaderActive = false
        flushSettings()
    })

    const onWheel = (event: WheelEvent) => {
        if (!shouldTurnPageForWheel(event.target)) return
        event.preventDefault()
        const dominantDelta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
        const direction = wheelPageTurnController.consume(dominantDelta, performance.now())
        if (!direction) return
        turnPage(current, direction)
    }
    current.root.addEventListener('wheel', onWheel, { passive: false })

    current.root.addEventListener('pointerdown', event => {
        if (event.target instanceof Element && !event.target.closest('.fqa-wide-account')) {
            current.root.querySelector('.fqa-wide-account-menu')?.remove()
        }
    })
    const onKeyDown = (event: KeyboardEvent) => {
        const menu = current.root.querySelector('.fqa-wide-account-menu')
        if (menu) {
            if (event.key === 'Escape') {
                event.preventDefault()
                menu.remove()
                current.root.focus({ preventScroll: true })
            }
            return
        }
        if (current.root.querySelector('.fqa-wide-scrim[open]') || event.defaultPrevented || isEditableTarget(event.target)) return
        if (event.key === ' ' && (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
            || (event.target instanceof Element && event.target.closest('button, a, [role="button"]')))) return
        if (!shouldHandlePageTurnKey(event.key, false)) return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!shouldHandlePageTurnKey(event.key, event.repeat)) return
        if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
            turnPage(current, 'next')
        } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
            turnPage(current, 'previous')
        }
    }
    window.addEventListener('keydown', onKeyDown, true)

    const observer = new ResizeObserver(() => measureAndRestore(current, current.anchor))
    observer.observe(current.frame)
    observer.observe(current.article)

    current.cleanup.push(
        () => controls.leftButton.removeEventListener('click', turnPrevious),
        () => controls.rightButton.removeEventListener('click', turnNext),
        () => current.root.removeEventListener('wheel', onWheel),
        () => window.removeEventListener('keydown', onKeyDown, true),
        () => observer.disconnect(),
    )
}

/** 测量 CSS 多栏的实际宽度并恢复指定语义块所在页。 */
function measureAndRestore(
    current: WideReaderRuntime,
    position?: SavedPosition | null,
    restoreMode: SpreadRestoreMode = 'semantic',
): void {
    if (runtime !== current) return
    const layout = measureLayout(current.frame, current.article)
    if (layout.columnsPerSpread !== current.layout.columnsPerSpread) {
        if (layout.columnsPerSpread === 1) {
            current.snapshot.resumeOffset = current.columnOffset
            current.columnOffset = 0
        } else {
            current.columnOffset = current.snapshot.resumeOffset ?? 0
        }
    }
    current.layout = layout
    const previewKey = `${PREVIEW_PREFIX}${current.snapshot.itemId}`
    const previewedPages = Number(sessionStorage.getItem(previewKey) ?? 0)
    const currentTotal = layout.pageMap.filter((page) => page?.itemId === current.snapshot.itemId).length
    if (current.openAtEnd) {
        current.columnOffset = calculateInitialColumnOffset(
            columnHistory.restore(current.snapshot.itemId, layout.columnsPerSpread), currentTotal,
        )
        sessionStorage.removeItem(previewKey)
    } else if (previewedPages > 0) {
        current.columnOffset = calculateInitialColumnOffset(previewedPages, currentTotal)
        sessionStorage.removeItem(previewKey)
        current.layout.totalSpreads = calculateCurrentSpreads(
            currentTotal - current.columnOffset,
            layout.columnsPerSpread,
        )
        current.spread = 0
        paintSpread(current)
        current.anchor = capturePosition(current)
        return
    }
    current.columnOffset = calculateInitialColumnOffset(current.columnOffset, currentTotal)
    if (current.columnOffset > 0) {
        current.layout.totalSpreads = calculateCurrentSpreads(
            currentTotal - current.columnOffset,
            layout.columnsPerSpread,
        )
    }
    const saved = position ?? current.anchor ?? loadPosition(current.snapshot.itemId)
    const target = saved
        ? current.article.querySelector<HTMLElement>(`[data-block-index="${saved.blockIndex}"]`)
        : null
    const targetSpread = target
        ? Math.floor(Math.max(0, target.offsetLeft + 0.5 - current.columnOffset * layout.columnStep) / Math.max(1, layout.spreadStep))
        : current.spread
    current.spread = resolveMeasuredSpread(
        current.spread,
        layout.totalSpreads,
        restoreMode,
        targetSpread,
        current.openAtEnd,
    )
    paintSpread(current)
    if (current.openAtEnd || !current.anchor) current.anchor = capturePosition(current)
}

/** 从多栏容器的实际横向延展计算总页数。 */
function measureLayout(frame: HTMLElement, article: HTMLElement): WideReaderLayout {
    const columnsPerSpread: 1 | 2 = window.matchMedia('(min-width: 920px)').matches ? 2 : 1
    alignContinuationChapters(frame, article)
    const computed = getComputedStyle(article)
    const gap = Number.parseFloat(computed.columnGap) || 0
    const fallbackWidth = (frame.clientWidth - gap * (columnsPerSpread - 1)) / columnsPerSpread
    const columnWidth = Number.parseFloat(computed.columnWidth) || fallbackWidth
    const columnStep = Math.max(1, columnWidth + gap)
    const last = article.lastElementChild as HTMLElement | null
    let extent = Math.max(frame.scrollWidth, article.scrollWidth, frame.clientWidth)
    if (last) extent = Math.max(extent, last.offsetLeft + Math.max(1, last.offsetWidth))
    // The frame itself is always two columns wide, even for one short page.
    const onePage = last && extent <= frame.clientWidth && last.offsetLeft < columnStep
        && last.getClientRects().length === 1
    const totalColumns = onePage ? 1 : Math.max(1, Math.round((extent + gap * 0.25) / columnStep))
    const chapterStarts = [...article.querySelectorAll<HTMLElement>('[data-chapter-id]')].map((heading) => ({
        itemId: heading.dataset.chapterId ?? '',
        title: heading.dataset.chapterTitle ?? '当前章节',
        startColumn: Math.round(Math.max(0, heading.offsetLeft) / columnStep),
    }))
    const terminal = article.querySelector<HTMLElement>('[data-terminal-page]')
    const terminalColumn = terminal
        ? Math.round(Math.max(0, terminal.offsetLeft) / columnStep)
        : null
    const continuationStart = chapterStarts[1]?.startColumn ?? terminalColumn
    const currentPages = continuationStart ?? totalColumns
    const navigableColumns = terminalColumn === null ? currentPages : currentPages + 1
    return {
        columnsPerSpread,
        totalSpreads: calculateCurrentSpreads(navigableColumns, columnsPerSpread),
        spreadStep: columnsPerSpread * columnStep,
        columnStep,
        pageMap: buildColumnPageMap(terminalColumn ?? totalColumns, chapterStarts),
        terminalColumn,
    }
}

/**
 * 确保每个预载章节标题位于物理页顶部。
 * 优先依赖 CSS 强制换栏；若浏览器忽略规则，则用透明补白填满上一页剩余空间。
 */
function alignContinuationChapters(frame: HTMLElement, article: HTMLElement): void {
    const frameTop = frame.getBoundingClientRect().top
    const columnHeight = frame.clientHeight
    article.querySelectorAll<HTMLElement>('.fqa-wide-chapter-heading.fqa-wide-continuation')
        .forEach((heading) => {
            const chapterBreak = heading.previousElementSibling as HTMLElement | null
            if (!chapterBreak?.classList.contains('fqa-wide-chapter-break')) return
            chapterBreak.style.height = '0px'
            const offsetTop = heading.getBoundingClientRect().top - frameTop
            const fill = calculateChapterBreakFill(offsetTop, columnHeight)
            chapterBreak.style.height = `${fill}px`
        })
}

/** 翻到上一页或下一页；到达章节边界时自动切章。 */
function turnPage(current: WideReaderRuntime, direction: 'previous' | 'next'): void {
    if (runtime !== current || current.root.dataset.loading || current.root.querySelector('.fqa-wide-scrim[open]')) return
    // 用户已经主动翻页，后续 ResizeObserver 重排不得再把位置强制拉回章节末尾。
    current.openAtEnd = false
    chapterEndNavigationIntent.clear(current.snapshot.itemId)
    const delta = direction === 'next' ? 1 : -1
    const candidate = current.spread + delta
    if (candidate < 0 || candidate >= current.layout.totalSpreads) {
        navigateChapter(current, direction)
        return
    }
    current.spread = candidate
    animatePage(current, direction)
    paintSpread(current)
    savePosition(current)
}

/** 将当前页应用到正文横向位移并刷新数字页码。 */
function paintSpread(current: WideReaderRuntime): void {
    // scrollLeft 在奇数栏末页会被最大滚动距离钳制半栏，正文位移可准确显示“末栏 + 空白栏”。
    const spreadOffset = calculateSpreadOffset(current.spread, current.layout.spreadStep)
    const initialOffset = current.columnOffset * current.layout.columnStep
    current.article.style.transform = `translate3d(${spreadOffset - initialOffset}px, 0, 0)`
    scheduleBubbles(current)
    const firstColumn = current.columnOffset + current.spread * current.layout.columnsPerSpread
    current.root.style.setProperty('--read-progress', String((current.spread + 1) / current.layout.totalSpreads))
    current.pageLabels.forEach((label, index) => {
        if (index >= current.layout.columnsPerSpread) {
            label.textContent = ''
            label.hidden = true
            return
        }
        label.hidden = false
        const column = firstColumn + index
        const page = current.layout.pageMap[column]
        if (page) {
            label.textContent = `${page.title}  ${page.page}/${page.total}`
        } else if (column === current.layout.terminalColumn) {
            label.textContent = '全书完'
        } else {
            label.textContent = ''
        }
    })
}

/** 重启克制的方向性翻页动画。 */
function animatePage(current: WideReaderRuntime, direction: 'previous' | 'next'): void {
    current.frame.classList.remove('fqa-wide-motion-next', 'fqa-wide-motion-previous')
    void current.frame.offsetWidth
    current.frame.classList.add(`fqa-wide-motion-${direction}`)
}

/** 使用原助手取得的完整目录定位并打开相邻章节。 */
function navigateChapter(current: WideReaderRuntime, direction: 'previous' | 'next'): void {
    if (current.root.dataset.loading) return
    chapterEndNavigationIntent.clear(current.snapshot.itemId)
    const chapters = current.snapshot.book?.chapter_list ?? []
    const index = chapters.findIndex((chapter) => chapter.item_id === current.snapshot.itemId)
    const target = index >= 0 ? chapters[index + (direction === 'next' ? 1 : -1)] : undefined
    if (!target) return
    columnHistory.remember(current.snapshot.itemId, current.columnOffset)
    if (direction === 'previous') chapterEndNavigationIntent.begin(target.item_id)
    if (direction === 'next') {
        const firstColumn = current.columnOffset + current.spread * current.layout.columnsPerSpread
        const previewedPages = countVisibleChapterPages(
            firstColumn,
            current.layout.columnsPerSpread,
            current.layout.pageMap,
            target.item_id,
        )
        if (previewedPages > 0) {
            sessionStorage.setItem(`${PREVIEW_PREFIX}${target.item_id}`, String(previewedPages))
        }
    }
    navigateToChapter(current, target.item_id)
}

/** 使用 replaceState 原地切章，保留书架历史项并让现有导航钩子加载正文。 */
function navigateToChapter(current: WideReaderRuntime, itemId: string): void {
    if (runtime !== current || itemId === current.snapshot.itemId) return
    chapterEndNavigationIntent.clear(current.snapshot.itemId)
    beginWideReaderTransition()
    replaceReaderChapter(unsafeWindow.history, itemId)
}

/** 打开带搜索与当前章定位的全高目录抽屉。 */
function registerParagraphs(article: HTMLElement, start: number, chapter: string, book: string) {
    let index = 0
    for (const block of [...article.children].slice(start)) {
        for (const p of block.matches('p') ? [block] : block.querySelectorAll('p')) {
            const text = p.textContent?.trim()
            const raw = p.getAttribute('idx')
            const id = raw && /^\d+$/.test(raw) ? Number(raw) : index
            index++
            if (!text) continue
            paragraphs.set(p, { book, paragraph: { chapter, index: id, text } })
        }
    }
}

const paragraphs = new WeakMap<Element, ReviewTarget>()
// Keep the current chapter and nearby chapter counts across reader remounts.
const counts = new Map<string, Map<string, number>>()
const buttons = new Map<Element, HTMLButtonElement>()
let controller = new AbortController()
let queue = new Map<Element, ReviewTarget>()
let activeRequests = 0
const attempted = new WeakSet<Element>()

function stopBubbles() {
    controller.abort()
    controller = new AbortController()
    queue.clear()
    buttons.clear()
}

function countCache(chapter: string) {
    let cache = counts.get(chapter)
    if (!cache) {
        cache = new Map()
        counts.set(chapter, cache)
        if (counts.size > 6) counts.delete(counts.keys().next().value!)
    }
    return cache
}

function placeBubble(current: WideReaderRuntime, p: Element, target: ReviewTarget, count: number) {
    const frame = current.frame.getBoundingClientRect()
    const range = document.createRange()
    range.selectNodeContents(p)
    const end = [...range.getClientRects()].filter(rect => rect.width > 0).pop()
    let button = buttons.get(p)
    if (!end || end.right <= frame.left || end.right > frame.right + 1) {
        if (button) button.hidden = true
        return
    }
    if (!button) {
        button = createButton(String(count), '查看段评（' + count + ' 条）')
        button.className = 'fqa-para-button'
        button.onclick = () => openReviews(current, target)
        current.root.append(button)
        buttons.set(p, button)
    }
    button.hidden = false
    const x = end.right - frame.left + current.frame.offsetLeft
    button.style.left = Math.min(x + 4, current.root.clientWidth - 32) + 'px'
    button.style.top = end.top + end.height / 2 + 'px'
}

function pumpCounts() {
    while (activeRequests < 2 && queue.size) {
        const [p, target] = queue.entries().next().value!
        queue.delete(p)
        if (!p.isConnected || attempted.has(p)) continue
        attempted.add(p)
        const { signal } = controller
        const { chapter, index, text } = target.paragraph!
        activeRequests++
        void requestReviews(target, 0, signal, 1).then(({ paragraphCount }) => {
            if (signal.aborted || !runtime || !p.isConnected) return
            countCache(chapter).set(index + ':' + text, paragraphCount)
            if (paragraphCount) placeBubble(runtime, p, target, paragraphCount)
        }).catch(() => {
            // Failed requests must not create unverified badges or retry on every flip.
        }).finally(() => {
            activeRequests--
            pumpCounts()
        })
    }
}

function scheduleBubbles(current: WideReaderRuntime) {
    const frame = current.frame.getBoundingClientRect()
    const visible = new Map<Element, ReviewTarget>()
    const rest = new Map<Element, ReviewTarget>()
    for (const [p, button] of buttons) {
        if (!p.isConnected) {
            button.remove()
            buttons.delete(p)
        }
    }
    for (const p of current.article.querySelectorAll('p')) {
        const target = paragraphs.get(p)
        if (!target?.paragraph) continue
        const { chapter, index, text } = target.paragraph
        const rect = p.getBoundingClientRect()
        const shown = rect.right > frame.left && rect.left < frame.right
        const count = countCache(chapter).get(index + ':' + text)
        if (count) placeBubble(current, p, target, count)
        if (count !== undefined || attempted.has(p)) continue
        if (shown) visible.set(p, target)
        else if (chapter === current.snapshot.itemId) rest.set(p, target)
    }
    queue = new Map([...visible, ...rest])
    pumpCounts()
}

function openReviews(current: WideReaderRuntime, target: ReviewTarget) {
    const dialog = createScrim()
    const panel = createElement('aside', 'fqa-wide-drawer fqa-review-panel')
    const header = createElement('div', 'fqa-wide-panel-heading')
    const title = document.createElement('strong')
    title.textContent = target.paragraph ? '段评' : '书评'
    const close = createCloseButton('关闭评论')
    header.append(title, close)
    const context = createElement('div', 'fqa-review-context')
    context.textContent = target.paragraph?.text || current.snapshot.book?.title || current.snapshot.title
    panel.append(header, context)
    showPanel(current, dialog, panel, close, title)
    renderReviews(panel, target, dialog)
}

function openDirectory(current: WideReaderRuntime): void {
    const chapters = current.snapshot.book?.chapter_list ?? []
    const scrim = createScrim()
    const drawer = createElement('aside', 'fqa-wide-drawer')
    const heading = createElement('div', 'fqa-wide-panel-heading')
    const headingText = document.createElement('strong')
    headingText.textContent = '章节目录'
    const book = createElement('div', 'fqa-wide-book-name')
    book.textContent = current.snapshot.book?.title || current.snapshot.title
    book.title = book.textContent
    const closeButton = createCloseButton('关闭目录')
    heading.append(headingText, closeButton)
    const search = document.createElement('input')
    search.className = 'fqa-wide-search'
    search.type = 'search'
    search.autofocus = true
    search.placeholder = '输入章号或标题搜索'
    search.setAttribute('aria-label', '搜索章节')
    const nav = createElement('nav', 'fqa-wide-directory-list')
    const tools = createElement('div', 'fqa-wide-directory-tools')
    const count = document.createElement('span')
    count.setAttribute('aria-live', 'polite')
    const locate = createButton('定位当前章', '定位当前章')
    const sort = createButton('倒序', '切换章节顺序')
    tools.append(count, locate, sort)
    drawer.append(heading, book, search, tools, nav)
    showPanel(current, scrim, drawer, closeButton, headingText)
    let reversed = false
    const render = () => {
        const list = reversed ? [...chapters].reverse() : chapters
        const matches = renderDirectory(current, nav, list, current.snapshot.itemId, search.value)
        count.textContent = search.value.trim() ? `找到 ${matches} 章` : `共 ${chapters.length} 章`
        nav.scrollTop = 0
    }
    const center = () => nav.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ block: 'center' })
    locate.disabled = !chapters.some(c => c.item_id === current.snapshot.itemId)
    locate.addEventListener('click', () => {
        if (search.value) {
            search.value = ''
            render()
        }
        center()
    })
    sort.addEventListener('click', () => {
        reversed = !reversed
        sort.textContent = reversed ? '正序' : '倒序'
        render()
    })
    search.addEventListener('input', render)
    search.addEventListener('keydown', event => {
        if (event.isComposing) return
        if (event.key === 'Enter') nav.querySelector('a')?.click()
        if (event.key === 'ArrowDown') {
            event.preventDefault()
            nav.querySelector('a')?.focus()
        }
    })
    render()
    requestAnimationFrame(center)
}

/** 根据查询词渲染目录链接。 */
function renderDirectory(
    current: WideReaderRuntime,
    nav: HTMLElement,
    chapters: ChapterItem[],
    currentItemId: string,
    query: string,
): number {
    nav.replaceChildren()
    const keyword = query.trim().normalize('NFKC').toLocaleLowerCase()
    const visible = keyword
        ? chapters.filter((chapter) => chapter.title.normalize('NFKC').toLocaleLowerCase().includes(keyword))
        : chapters
    if (visible.length === 0) {
        const empty = document.createElement('p')
        empty.textContent = chapters.length === 0 ? '目录尚未加载' : '没有匹配章节'
        nav.append(empty)
        return 0
    }
    const fragment = document.createDocumentFragment()
    visible.forEach((chapter) => {
        const link = document.createElement('a')
        link.href = createReaderChapterUrl(chapter.item_id)
        link.textContent = chapter.title
        link.title = chapter.title
        if (chapter.item_id === currentItemId) link.setAttribute('aria-current', 'page')
        link.addEventListener('click', (event) => {
            event.preventDefault()
            nav.closest('dialog')?.close()
            navigateToChapter(current, chapter.item_id)
        })
        fragment.append(link)
    })
    nav.append(fragment)
    return visible.length
}

/** 打开分页阅读专用的主题与排版设置面板。 */
function openReaderSettings(current: WideReaderRuntime): void {
    const scrim = createScrim()
    const panel = createElement('section', 'fqa-wide-settings')
    const heading = createElement('div', 'fqa-wide-panel-heading')
    const headingText = document.createElement('strong')
    headingText.textContent = '显示设置'
    const closeButton = createCloseButton('关闭显示设置')
    heading.append(headingText, closeButton)
    const themeLabel = createElement('div', 'fqa-wide-section-label')
    themeLabel.textContent = '阅读主题'
    panel.append(heading, themeLabel)

    const themes = createElement('div', 'fqa-wide-themes')
    const themeOptions: Array<{ value: WideReaderTheme; label: string }> = [
        { value: 'system', label: '跟随系统' },
        { value: 'light', label: '明亮' },
        { value: 'paper', label: '羊皮纸' },
        { value: 'green', label: '护眼绿' },
        { value: 'gray', label: '雾灰' },
        { value: 'dark', label: '深夜' },
    ]
    themeOptions.forEach(({ value: theme, label }) => {
        const button = createButton(label, `切换为${label}`)
        button.dataset.theme = theme
        button.setAttribute('aria-pressed', String(settings.wideReaderTheme === theme))
        button.addEventListener('click', () => {
            settings.wideReaderTheme = theme
            flushSettings()
            current.root.dataset.theme = theme
            themes.querySelectorAll('button').forEach((item) => item.setAttribute('aria-pressed', String(item === button)))
        })
        themes.append(button)
    })
    const fonts = createElement('div', 'fqa-wide-fonts')
    const fontLabel = createElement('span', 'fqa-wide-section-label')
    fontLabel.textContent = '正文字体'
    const fontSelect = document.createElement('select')
    fontSelect.className = 'fqa-wide-select'
    fontSelect.setAttribute('aria-label', '正文字体')
    const fontOptions: Array<{ value: WideReaderFont; label: string }> = [
        { value: 'system', label: '跟随助手设置' },
        { value: 'yahei', label: '微软雅黑' },
        { value: 'sans', label: '现代黑体' },
        { value: 'serif', label: '系统衬线' },
        { value: 'song', label: '宋体' },
        { value: 'kai', label: '楷体' },
        { value: 'fangsong', label: '仿宋' },
    ]
    fontOptions.forEach(({ value, label }) => {
        const option = document.createElement('option')
        option.value = value
        option.textContent = label
        option.selected = settings.wideReaderFont === value
        fontSelect.append(option)
    })
    fontSelect.addEventListener('change', () => {
        settings.wideReaderFont = fontSelect.value as WideReaderFont
        flushSettings()
    })
    fonts.append(fontLabel, fontSelect)
    const preview = createElement('div', 'fqa-wide-preview')
    preview.textContent = '风吹过树梢，月光落在书页上。'
    panel.append(themes, preview, fonts)
    panel.append(
        createRangeField('字号', 16, 24, 1, () => settings.wideReaderFontSize, (value) => {
            settings.wideReaderFontSize = value
        }),
        createRangeField('行高', 1.4, 2.6, 0.05, () => settings.wideReaderLineHeight, (value) => {
            settings.wideReaderLineHeight = value
        }),
        createRangeField('栏间距', 32, 112, 4, () => settings.wideReaderColumnGap, (value) => {
            settings.wideReaderColumnGap = value
        }),
        createRangeField('页边距', 32, 120, 4, () => settings.wideReaderPageMargin, (value) => {
            settings.wideReaderPageMargin = value
        }),
    )
    const actions = createElement('div', 'fqa-wide-panel-actions')
    const reset = createButton('恢复默认排版', '恢复默认字体、字号、行高和间距')
    reset.addEventListener('click', () => {
        settings.wideReaderFont = DEFAULT_SETTINGS.wideReaderFont
        fontSelect.value = settings.wideReaderFont
        const defaults = [DEFAULT_SETTINGS.wideReaderFontSize, DEFAULT_SETTINGS.wideReaderLineHeight,
            DEFAULT_SETTINGS.wideReaderColumnGap, DEFAULT_SETTINGS.wideReaderPageMargin]
        panel.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach((input, i) => {
            input.value = String(defaults[i])
            input.dispatchEvent(new Event('input'))
        })
    })
    const done = createButton('完成', '完成显示设置')
    done.addEventListener('click', () => scrim.close())
    actions.append(reset, done)
    panel.append(actions)
    showPanel(current, scrim, panel, closeButton, headingText)
    scrim.addEventListener('close', flushSettings, { once: true })
}

/** 创建一个带数值显示的范围设置项。 */
function createRangeField(
    label: string,
    min: number,
    max: number,
    step: number,
    readValue: () => number,
    writeValue: (value: number) => void,
): HTMLElement {
    const field = createElement('label', 'fqa-wide-field')
    const text = document.createElement('span')
    text.textContent = label
    const input = document.createElement('input')
    input.type = 'range'
    input.min = String(min)
    input.max = String(max)
    input.step = String(step)
    input.value = String(readValue())
    const output = document.createElement('output')
    input.setAttribute('aria-label', label)
    const format = () => step < 1 ? Number(input.value).toFixed(2) : input.value + ' px'
    output.textContent = format()
    input.addEventListener('input', () => {
        const value = Number(input.value)
        output.textContent = format()
        writeValue(value)
    })
    field.append(text, input, output)
    return field
}

/** 在排版参数变化后保持当前语义块并重新测量。 */
function reflowAfterSettings(current: WideReaderRuntime): void {
    const position = current.anchor ?? capturePosition(current)
    applyReaderVariables(current.root)
    requestAnimationFrame(() => measureAndRestore(current, position))
}

/** 把当前设置映射成分页层使用的 CSS 变量。 */
function applyReaderVariables(root: HTMLElement): void {
    root.style.setProperty('--fqa-wide-font-size', `${settings.wideReaderFontSize}px`)
    root.style.setProperty('--fqa-wide-line-height', String(settings.wideReaderLineHeight))
    root.style.setProperty('--fqa-wide-gap', `${settings.wideReaderColumnGap}px`)
    root.style.setProperty('--fqa-wide-margin', `${settings.wideReaderPageMargin}px`)
    root.style.setProperty('--fqa-wide-font-family', resolveReaderFont())
}

/** 将内置字体方案转换成跨平台 CSS 字体栈。 */
function resolveReaderFont(): string {
    const fonts: Record<WideReaderFont, string> = {
        system: settings.readerFont || "'Microsoft YaHei', system-ui, sans-serif",
        yahei: "'Microsoft YaHei', '微软雅黑', sans-serif",
        sans: "'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif",
        serif: "'Noto Serif SC', 'Source Han Serif SC', serif",
        song: "SimSun, 'Songti SC', 'Noto Serif SC', serif",
        kai: "KaiTi, STKaiti, 'Kaiti SC', serif",
        fangsong: "FangSong, STFangsong, 'Fangsong SC', serif",
    }
    return fonts[settings.wideReaderFont]
}

/** 保存当前视口内最靠左的语义内容块。 */
function savePosition(current: WideReaderRuntime): void {
    const position = capturePosition(current)
    current.anchor = position
    if (!position) return
    GM_setValue(`${POSITION_PREFIX}${current.snapshot.itemId}`, JSON.stringify(position))
}

/** 查找当前 spread 内最靠左的内容块。 */
function capturePosition(current: WideReaderRuntime): SavedPosition | null {
    const logicalLeft = current.columnOffset * current.layout.columnStep
        + current.spread * current.layout.spreadStep
    const blocks = [...current.article.querySelectorAll<HTMLElement>('[data-block-index]')]
    const visible = blocks.find((block) => block.offsetLeft + block.offsetWidth >= logicalLeft - 1)
        ?? blocks[blocks.length - 1]
    const blockIndex = Number(visible?.dataset.blockIndex)
    return Number.isInteger(blockIndex) ? { blockIndex } : null
}

/** 读取指定章节上次保存的语义块位置。 */
function loadPosition(itemId: string): SavedPosition | null {
    try {
        const raw = GM_getValue(`${POSITION_PREFIX}${itemId}`)
        if (typeof raw !== 'string') return null
        const value = JSON.parse(raw) as Partial<SavedPosition>
        return Number.isInteger(value.blockIndex) ? { blockIndex: value.blockIndex! } : null
    } catch {
        return null
    }
}

/** 创建用于目录和设置面板的遮罩层。 */
function createScrim(): HTMLDialogElement {
    return createElement('dialog', 'fqa-wide-scrim')
}

function showPanel(current: WideReaderRuntime, dialog: HTMLDialogElement, panel: HTMLElement,
    close: HTMLButtonElement, title: HTMLElement): void {
    dialog.setAttribute('aria-label', title.textContent || '')
    dialog.append(panel)
    current.root.append(dialog)
    close.addEventListener('click', () => dialog.close())
    dialog.addEventListener('click', event => {
        if (event.target === dialog) dialog.close()
    })
    dialog.addEventListener('cancel', event => {
        event.preventDefault()
        dialog.close()
        current.root.focus({ preventScroll: true })
    })
    dialog.addEventListener('close', () => {
        dialog.remove()
        if (runtime === current) current.root.focus({ preventScroll: true })
    }, { once: true })
    dialog.showModal()
}

/** 创建带类名的普通 HTML 元素。 */
function createElement<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag)
    element.className = className
    return element
}

/** 创建包含中文可访问标签的按钮。 */
function createButton(text: string, label: string): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = text
    button.setAttribute('aria-label', label)
    button.title = label
    return button
}

/** 创建与面板风格一致的圆形关闭按钮。 */
function createCloseButton(label: string): HTMLButtonElement {
    const button = createButton('×', label)
    button.className = 'fqa-wide-close'
    return button
}

/** 创建分页顶栏账户入口，登录时显示头像，游客显示通用图标。 */
function createAccountButton(): HTMLButtonElement {
    const button = createButton('', '打开账户与助手菜单')
    button.className = 'fqa-wide-account-button'
    const avatar = userState.userInfo?.avatar
    if (avatar) {
        const image = document.createElement('img')
        image.src = avatar
        image.alt = ''
        button.append(image)
    }
    const name = document.createElement('span')
    name.textContent = userState.userInfo?.username || '账户'
    button.append(name)
    return button
}

/** 打开分页模式专用账户菜单，保留书架、会员、退出和助手设置入口。 */
async function openAccountMenu(current: WideReaderRuntime, anchor: HTMLElement): Promise<void> {
    const existing = current.root.querySelector('.fqa-wide-account-menu')
    if (existing) {
        existing.remove()
        current.root.focus({ preventScroll: true })
        return
    }
    const menu = createElement('div', 'fqa-wide-account-menu')
    menu.setAttribute('role', 'menu')
    let summary: HTMLElement | null = null
    if (userState.isLogin && userState.userInfo) {
        summary = createElement('div', 'fqa-wide-account-summary')
        summary.textContent = formatAccountSummary(userState.userInfo)
        menu.append(summary)
        appendAccountLink(menu, '我的书架', '/bookshelf')
        appendAccountAction(menu, '兑换会员', () => triggerNativeUserAction('兑换会员'))
        appendAccountAction(menu, '退出登录', () => triggerNativeUserAction('退出登录'))
    } else {
        appendAccountLink(menu, '登录 / 注册', '/login')
    }
    const settingsButton = createButton('助手设置', '打开助手设置')
    settingsButton.setAttribute('role', 'menuitem')
    settingsButton.addEventListener('click', () => {
        menu.remove()
        openSettings()
    })
    menu.append(settingsButton)
    anchor.parentElement?.append(menu)

    // 菜单先立即显示；统计在后台补全，慢接口不会阻塞入口展示。
    if (summary) {
        try {
            const detail = await withTimeout(getDetailedUserInfo(), 2500)
            if (detail && summary.isConnected) summary.textContent = formatAccountSummary(detail)
        } catch (error) {
            console.warn('[fqa:分页菜单] 阅读统计加载失败', error)
        }
    }
}

/** 生成账户菜单摘要；统计尚未缓存时只显示用户名，不展示永久加载文案。 */
function formatAccountSummary(user: typeof userState.userInfo): string {
    if (!user) return '账户'
    if (user.read_book_num === undefined || user.read_book_time === undefined) return user.username
    return `${user.username} · 阅读 ${user.read_book_num} 本 · ${formatReadingTime(user.read_book_time)}`
}

/** 为用户统计请求增加超时兜底，防止菜单长期停留在等待状态。 */
async function withTimeout<T>(task: Promise<T>, timeoutMilliseconds: number): Promise<T | null> {
    let timer: number | undefined
    const timeout = new Promise<null>((resolve) => {
        timer = window.setTimeout(() => resolve(null), timeoutMilliseconds)
    })
    try {
        return await Promise.race([task, timeout])
    } finally {
        if (timer !== undefined) window.clearTimeout(timer)
    }
}

/** 将毫秒阅读时长格式化为紧凑的小时分钟文本。 */
function formatReadingTime(milliseconds: bigint | number): string {
    const safeMilliseconds = typeof milliseconds === 'bigint'
        ? milliseconds
        : BigInt(Math.max(0, Math.trunc(milliseconds)))
    const totalMinutes = safeMilliseconds / 60_000n
    return `${totalMinutes / 60n} 时 ${totalMinutes % 60n} 分`
}

/** 向账户菜单加入一个站内导航项。 */
function appendAccountLink(menu: HTMLElement, label: string, href: string): void {
    const link = document.createElement('a')
    link.href = href
    link.textContent = label
    link.setAttribute('role', 'menuitem')
    menu.append(link)
}

/** 向账户菜单加入一个转发至原站行为的按钮。 */
function appendAccountAction(menu: HTMLElement, label: string, action: () => Promise<void>): void {
    const button = createButton(label, label)
    button.setAttribute('role', 'menuitem')
    button.addEventListener('click', () => void action())
    menu.append(button)
}

/**
 * 唤起原站头像菜单并点击指定项目。
 * 兑换会员和退出登录由番茄自身事件处理，避免脚本猜测接口或登录地址。
 */
async function triggerNativeUserAction(label: string): Promise<void> {
    const findAction = (): HTMLElement | null => [...document.querySelectorAll<HTMLElement>('a, button, [role="menuitem"]')]
        .find((element) => !element.closest(`#${ROOT_ID}`) && element.textContent?.trim() === label) ?? null
    let action = findAction()
    if (!action) {
        const avatar = document.querySelector<HTMLElement>('.slogin-user-avatar, [class*="user-avatar"]')
        avatar?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
        avatar?.click()
        await new Promise<void>((resolve) => window.setTimeout(resolve, 120))
        action = findAction()
    }
    if (action) action.click()
    else console.warn(`[fqa:分页菜单] 未找到原站“${label}”入口`)
}

/** 在原网页右侧创建重新进入分页阅读的固定入口。 */
function showWideReaderEntry(): void {
    if (document.getElementById(ENTRY_ID) || !lastSnapshot || lastSnapshot.comic) return
    ensureWideReaderStyle()
    const button = createButton('分页阅读', '重新进入沉浸式分页阅读')
    button.id = ENTRY_ID
    button.addEventListener('click', () => {
        settings.wideReaderActive = true
        flushSettings()
    })
    document.body.append(button)
}

/** 移除原网页上的分页阅读恢复入口。 */
function removeWideReaderEntry(): void {
    document.getElementById(ENTRY_ID)?.remove()
}

/** 判断键盘事件是否来自可编辑控件。 */
function isEditableTarget(target: EventTarget | null): boolean {
    return target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || (target instanceof HTMLElement && target.isContentEditable)
}

// 唯一分页开关同时控制当前状态和持久化偏好，修改后无需刷新页面。
watch(
    () => settings.wideReaderActive,
    (active) => {
        if (!active) {
            unmountWideReader()
            showWideReaderEntry()
        } else if (lastSnapshot && !lastSnapshot.comic) {
            mountWideReader(lastSnapshot)
        }
    },
)

// 助手设置页修改配色或排版时，已打开的分页层应即时刷新并保持当前位置。
watch(
    () => [
        settings.wideReaderTheme,
        settings.wideReaderFont,
        settings.readerFont,
        settings.wideReaderFontSize,
        settings.wideReaderLineHeight,
        settings.wideReaderColumnGap,
        settings.wideReaderPageMargin,
    ],
    () => {
        if (!runtime) return
        runtime.root.dataset.theme = settings.wideReaderTheme
        reflowAfterSettings(runtime)
    },
)
