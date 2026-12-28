import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replyMessages, bubbleDelay } from '../lib/conversation.js'

test('conversation: 显式语义分条保留顺序，单句不凑条数，逗号不机械切开', () => {
  assert.deepEqual(replyMessages({messages:['嗯，我听着。','后面怎么样了？']}).messages,['嗯，我听着。','后面怎么样了？'])
  assert.deepEqual(replyMessages({text:'好呀。'}).messages,['好呀。'])
  const sentence='这是一段包含逗号的想法，'+ '我想先把一个意思说清楚，'.repeat(5)+'再接着说。'
  assert.deepEqual(replyMessages({text:sentence}).messages,[sentence])
})

test('conversation: 长段落只在句末切开，最多三条且不丢正文', () => {
  const text=Array.from({length:5},(_,i)=>`${i}：${'慢慢说'.repeat(10)}。`).join('')
  const result=replyMessages({text})
  assert.equal(result.ok,true)
  assert.ok(result.messages.length<=3 && result.messages.length>1)
  assert.equal(result.messages.join(''),text)
})

test('conversation: 先审查全部气泡；后面的秘密不能通过拆条漏出', () => {
  assert.equal(replyMessages({messages:['先说一句安全的话。','密钥是 '+'sk-'+'a'.repeat(20)]}).ok,false)
  assert.equal(replyMessages({messages:['好。',123]}).ok,false)
  assert.equal(replyMessages({text:'好'.repeat(301)}).reason,'too-long')
  assert.equal(replyMessages({messages:[]}).ok,false)
  assert.ok(bubbleDelay('好。')>=600 && bubbleDelay('话'.repeat(100))<=1400)
})
