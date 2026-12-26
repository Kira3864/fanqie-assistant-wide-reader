import { expect, it } from 'vitest'
import { parseReviews, reviewUrl } from '../src/api/readerComments'

const target = { book: '42', paragraph: { chapter: '71', index: 0, text: 'First line' } }
const row = { book_id: '42', group_id: '71', comment_id: '9', text: 'Hello', reply_list: [{text:'Hi'}] }
const data = { comments: [row], para_src_content: 'First line', has_more: true, next_offset: 5 }
it('reads the first paragraph including replies and pagination', () => {
    expect(new URL(reviewUrl(target, 0)).searchParams.get('para_index')).toBe('0')
    const result = parseReviews(target, 0, { code: 0, data })
    expect(result.next).toBe(5)
    expect(result.items[0]?.replies[0]?.text).toBe('Hi')
})
it('rejects unrelated paragraphs and unrelated chapters', () => {
    expect(() => parseReviews(target, 0, {code:0, data:{...data,para_src_content:'Second'}})).toThrow()
    expect(() => parseReviews(target, 0, {code:0, data:{...data,comments:[{...row,group_id:'72'}]}})).toThrow()
})
it('distinguishes null final pages from service failures', () => {
    expect(parseReviews(target,5,{code:0,data:{comments:null,has_more:false}})).toEqual({items:[],paragraphCount:0,next:null})
    expect(() => parseReviews(target,0,{Code:110001})).toThrow()
})
it('accepts only reviews from the selected book', () => {
    const result = {code:0,data:{comment:[row]}}
    expect(parseReviews({book:'42'},0,result).items[0]?.text).toBe('Hello')
    expect(() => parseReviews({book:'99'},0,result)).toThrow()
})

it('shows verified paragraph totals, not the number of results on the first page', () => {
    expect(parseReviews(target,0,{code:0,data:{...data,count:7}}).paragraphCount).toBe(7)
    expect(parseReviews(target,0,{code:0,data:{...data,count:0}}).paragraphCount).toBe(0)
    expect(parseReviews(target,0,{code:0,data:{...data,comments:[],count:9}}).paragraphCount).toBe(0)
    expect(parseReviews(target,0,{code:0,data}).paragraphCount).toBe(0)
})

it('accepts a selected phrase only at its reported paragraph and character range', () => {
    const selection = (index: number, start: number) => ({
        code: 0, data: { ...data, para_src_content: 'line', comments: [row, {
            ...row, comment_id: '10', comment_pos: {
                start_para_index: index, end_para_index: index, start_word_pos: start, end_word_pos: 10,
            },
        }] },
    })
    expect(parseReviews(target, 0, selection(0, 6)).items).toHaveLength(2)
    expect(() => parseReviews(target, 0, selection(1, 6))).toThrow()
    expect(() => parseReviews(target, 0, selection(0, 3))).toThrow()
})
