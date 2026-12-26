export type ReviewTarget = { book: string, paragraph?: { chapter: string, index: number, text: string } }

export function reviewUrl({ book, paragraph }: ReviewTarget, offset: number, limit = 5) {
    if (!/^\d+$/.test(book)) throw Error('书籍编号无效')
    const query = new URLSearchParams({ aid: '1967', book_id: book, count: String(limit), offset: String(offset) })
    if (paragraph) {
        query.set('item_id', paragraph.chapter)
        query.set('item_version', '1')
        query.set('para_index', String(paragraph.index))
        query.set('sort', '2')
        return 'https://api5-normal-sinfonlineb.fqnovel.com/reading/ugc/idea/comment_list/v/?' + query
    }
    return 'https://api3-normal-sinfonlineb.fqnovel.com/reading/ugc/novel_comment/book/v/?' + query
}

function normalize(text: string) {
    return text.normalize('NFKC').replace(/[\s\u200b]/g, '')
}

function message(row: any) {
    return { name: String(row?.user_info?.user_name || '读者'), text: String(row?.text || '（非文字内容）') }
}

export function parseReviews(target: ReviewTarget, offset: number, result: any) {
    const data = result?.data
    const code = result?.code ?? result?.Code
    if (code !== 0 || !data) throw Error('评论服务暂不可用' + (code == null ? '' : '（' + code + '）'))
    const p = target.paragraph
    const raw = p ? data.comments : data.comment
    const rows = raw === null && data.has_more === false ? [] : raw
    if (!Array.isArray(rows)) throw Error('未能读取评论列表')
    if (p && rows.length) {
        const source = normalize(String(data.para_src_content ?? ''))
        // A selection comment can make the response quote just the selected text.
        const matchesSelection = () => rows.some((row: any) => {
            const pos = row?.comment_pos
            if (Number(pos?.start_para_index) !== p.index || Number(pos?.end_para_index) !== p.index) return false
            const start = pos.start_word_pos
            const end = pos.end_word_pos
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > p.text.length) return false
            return normalize(p.text.slice(start, end)) === source
        })
        if (!source || (source !== normalize(p.text) && !matchesSelection())) {
            throw Error('评论对应的原文与当前段落不一致，已停止显示')
        }
    }
    const items = rows.map((row: any) => {
        if (String(row?.book_id) !== target.book || (p && String(row.group_id) !== p.chapter)) {
            throw Error('评论与当前书籍或章节不匹配')
        }
        return { ...message(row), id: String(row.comment_id),
            replies: Array.isArray(row.reply_list) ? row.reply_list.map(message) as ReturnType<typeof message>[] : [] }
    })
    const next = Number(data.next_offset)
    const count = Number(data.count)
    const paragraphCount = p && offset === 0 && rows.length && Number.isSafeInteger(count) && count > 0 ? count : 0
    return { items, paragraphCount, next: data.has_more && Number.isSafeInteger(next) && next > offset ? next : null }
}

export function requestReviews(target: ReviewTarget, offset: number, signal: AbortSignal, limit = 5) {
    return new Promise<ReturnType<typeof parseReviews>>((resolve, reject) => {
        const fail = () => reject(Error('评论加载失败，请检查网络或脚本域名权限'))
        const request = GM_xmlhttpRequest({
            method: 'GET', url: reviewUrl(target, offset, limit), anonymous: true, timeout: 10000,
            onerror: fail, ontimeout: fail, onabort: fail,
            onload(response) {
                if (response.status !== 200) return fail()
                try {
                    resolve(parseReviews(target, offset, JSON.parse(response.responseText)))
                } catch (err) {
                    if (err instanceof SyntaxError) fail()
                    else reject(err)
                }
            },
        })
        signal.addEventListener('abort', () => request.abort(), { once: true })
    })
}
