import { requestReviews, type ReviewTarget } from './api/readerComments'

const emoji = new Map(Object.entries({
    奸笑:'😏', 捂脸:'🤦', 笑:'😄', 偷笑:'🤭', 快哭了:'🥹', 委屈:'🥺', 赞:'👍', 微笑:'🙂',
    流泪:'😢', 大哭:'😭', 笑哭:'😂', 笑着哭:'😂', 喜极而泣:'😂', 笑死:'🤣', 大笑:'😆',
    呲牙:'😁', 龇牙:'😁', 害羞:'☺️', 可爱:'🥰', 爱慕:'😍', 色:'😍', 飞吻:'😘', 爱心:'❤️',
    红心:'❤️', 比心:'🫶', 玫瑰:'🌹', 心碎:'💔', 鼓掌:'👏', 祈祷:'🙏', 握手:'🤝', 强:'👍',
    赞同:'👍', 机智:'😎', 酷:'😎', 思考:'🤔', 疑问:'❓', 什么:'😳', 震惊:'😱', 惊讶:'😮',
    发怒:'😡', 怒:'😠', 翻白眼:'🙄', 白眼:'🙄', 尴尬:'😅', 泪奔:'😭', 无语:'😑',
    吃瓜:'🍉', 看:'👀', 眼睛:'👀', 吐舌:'😛', 调皮:'😜', 晕:'😵', 困:'😪', 睡:'😴',
    嘘:'🤫', 抠鼻:'🫢', 吐:'🤮', 狗头:'🐶', 滑稽:'🙃', 送心:'💗', 摸头:'🫳', 亲亲:'😚',
    做鬼脸:'🤪', 撇嘴:'😒', 捂嘴笑:'🤭', 石化:'🗿', 炸弹:'💣', 666:'👍',
}))

export function displayComment(text: string) {
    return text.replace(/\[([^\[\]\n]{1,12})\]/g, (token, key) => emoji.get(key) ?? token)
}

export function renderReviews(panel: HTMLElement, target: ReviewTarget, dialog: HTMLDialogElement) {
    const list = document.createElement('div')
    list.className = 'fqa-review-list'
    const status = document.createElement('div')
    status.setAttribute('role', 'status')
    const more = document.createElement('button')
    const seen = new Set<string>()
    let offset = 0
    let pending: AbortController | undefined
    dialog.addEventListener('close', () => pending?.abort(), { once: true })
    async function load() {
        more.disabled = true
        more.hidden = !!target.paragraph
        more.textContent = '正在加载…'
        status.textContent = ''
        pending = new AbortController()
        try {
            while (dialog.open) {
                if (target.paragraph && !offset) status.textContent = '加载段评中…'
                const page = await requestReviews(target, offset, pending.signal, target.paragraph ? 20 : 5)
                if (!dialog.open) return
                const previousSize = seen.size
                for (const item of page.items) {
                    if (seen.has(item.id)) continue
                    seen.add(item.id)
                    const row = document.createElement('section')
                    const name = document.createElement('strong')
                    name.textContent = item.name
                    const body = document.createElement('p')
                    body.textContent = displayComment(item.text)
                    row.append(name, body)
                    if (item.replies.length) {
                        const replies = document.createElement('div')
                        replies.className = 'fqa-review-replies'
                        const preview = 5
                        const makeReply = (reply: typeof item.replies[number]) => {
                            const line = document.createElement('p')
                            const author = document.createElement('strong')
                            author.textContent = reply.name
                            const text = document.createElement('span')
                            text.textContent = displayComment(reply.text)
                            line.append(author, text)
                            return line
                        }
                        replies.append(...item.replies.slice(0, preview).map(makeReply))
                        if (item.replies.length > preview) {
                            const extra = document.createElement('div')
                            extra.hidden = true
                            const toggle = document.createElement('button')
                            toggle.type = 'button'
                            const label = '查看剩余 ' + (item.replies.length - preview) + ' 条回复'
                            toggle.textContent = label
                            toggle.setAttribute('aria-expanded', 'false')
                            toggle.onclick = () => {
                                if (!extra.childElementCount) extra.append(...item.replies.slice(preview).map(makeReply))
                                extra.hidden = !extra.hidden
                                toggle.textContent = extra.hidden ? label : '收起回复'
                                toggle.setAttribute('aria-expanded', String(!extra.hidden))
                            }
                            replies.append(extra, toggle)
                        }
                        row.append(replies)
                    }
                    list.insertBefore(row, status)
                }
                if (page.next !== null) {
                    offset = page.next
                    if (target.paragraph) {
                        if (seen.size === previousSize) throw Error('接口没有返回新评论')
                        status.textContent = '已加载 ' + seen.size + ' 条，继续加载…'
                        continue
                    }
                    more.textContent = '加载更多'
                } else {
                    more.remove()
                    status.textContent = seen.size ? '已到底' : '暂无评论'
                }
                break
            }
        } catch (error) {
            status.textContent = error instanceof Error ? error.message : '加载失败'
            more.hidden = false
            more.textContent = '重试'
        } finally {
            more.disabled = false
            pending = undefined
        }
    }
    list.append(status, more)
    panel.append(list)
    more.onclick = load
    void load()
}
