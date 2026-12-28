import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StickerLibrary, collectionIntent } from '../lib/sticker-library.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1cAAAAASUVORK5CYII=', 'base64')
const args = { tag: 'cat', description: '猫猫歪头，适合疑惑时回应', isSticker: true, containsPrivateInfo: false }
async function fixture(run, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sticker-library-'))
  const source = join(root, 'source.png')
  await writeFile(source, png)
  const candidate = { dest: source, attached: true, validated: true }
  const libraryRoot = join(root, 'collection')
  try { await run(new StickerLibrary(libraryRoot, options), candidate, libraryRoot) }
  finally { await rm(root, { recursive: true, force: true }) }
}

test('collection: 保存去重、重启后检索原图，索引不携带源文件或对话', async () => {
  await fixture(async (library, candidate, root) => {
    const first = await library.save(candidate, args)
    assert.equal(first.ok, true)
    assert.equal((await library.save(candidate, args)).duplicate, true)
    const resumed = new StickerLibrary(root)
    const results = await resumed.search({ query: '歪头' })
    assert.equal(results.length, 1)
    assert.deepEqual(Object.keys(results[0]).sort(), ['description', 'id', 'tag'])
    const selected = await resumed.resolve(first.id)
    assert.deepEqual(await readFile(selected.path), png)
    assert.doesNotMatch(await readFile(join(root, 'index.json'), 'utf8'), /source\.png|sender|umo/)
    await writeFile(selected.path, 'tampered')
    assert.equal(await resumed.resolve(first.id), null)
    assert.equal(await resumed.resolve('../source.png'), null)
  })
})

test('collection: 不可见、未验证、含私人信息或不是表情时不收藏', async () => {
  await fixture(async (library, candidate) => {
    assert.equal((await library.save({ ...candidate, attached: false }, args)).ok, false)
    assert.equal((await library.save({ ...candidate, validated: false }, args)).ok, false)
    assert.equal((await library.save(candidate, { ...args, containsPrivateInfo: true })).ok, false)
    assert.equal((await library.save(candidate, { ...args, isSticker: false })).ok, false)
    assert.equal((await library.save(candidate, { ...args, description: '主人的猫咪' })).ok, false)
    assert.equal((await library.save(candidate, { ...args, description: '看 https://example.com' })).ok, false)
    assert.equal((await library.search()).length, 0)
  })
})

test('collection: 别存这张会停用现有收藏，重启也不自动收回；明确重收才解除', async () => {
  await fixture(async (library, candidate, root) => {
    const saved = await library.save(candidate, args)
    assert.equal((await library.block([candidate])).removed, 1)
    assert.equal(await library.resolve(saved.id), null)
    assert.equal((await new StickerLibrary(root).save(candidate, args)).reason, 'owner-blocked')
    assert.equal((await library.save(candidate, args, { explicit: true })).ok, true)
    assert.equal(collectionIntent('存这张'), 'save')
    assert.equal(collectionIntent('这张不要保存'), 'block')
    assert.equal(collectionIntent('别存这张'), 'block')
  })
})

test('collection: 配额和索引损坏时不覆盖或默默扩容', async () => {
  await fixture(async (library, candidate, root) => {
    const result = await library.save(candidate, args)
    assert.equal(result.ok, true)
    const other = join(root, 'other.png')
    await writeFile(other, Buffer.concat([png, Buffer.from('different')]))
    assert.equal((await library.save({ ...candidate, dest: other }, args)).reason, 'library-full')
  }, { maxItems: 1 })
  await fixture(async (library, candidate, root) => {
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'index.json'), 'broken')
    await assert.rejects(library.save(candidate, args))
    assert.equal(await readFile(join(root, 'index.json'), 'utf8'), 'broken')
  })
})
