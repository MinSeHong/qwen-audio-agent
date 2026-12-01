import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import {
  KNOWLEDGE_LIMITS,
  KnowledgeImportError,
  KnowledgeLibrary,
  classifySource,
} from '../src/knowledge/providers/local/library.mjs'

const OWNER = 'user_personal'
const NOW = Date.parse('2026-08-26T09:00:00Z')

test('concurrent Gateway imports preserve the shared index', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qwaudio-shared-knowledge-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docs = join(root, 'documents')
  const indexPath = join(root, 'index.json')
  const moduleUrl = new URL('../src/knowledge/providers/local/library.mjs', import.meta.url).href
  const workers = Array.from({ length: 4 }, (_, worker) => {
    const source = join(root, `source-${worker}.md`)
    writeFileSync(source, `# Document ${worker}`)
    const script = `
      import { KnowledgeLibrary } from ${JSON.stringify(moduleUrl)};
      const library = new KnowledgeLibrary(${JSON.stringify({ documentDirectory: docs, indexPath })});
      for (let i = 0; i < 8; i++) {
        library.import({ ownerId: 'worker-' + ${worker} + '-' + i, sourcePath: ${JSON.stringify(source)} });
      }
    `
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', data => { stderr += data })
      child.on('error', reject)
      child.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(stderr || signal)))
    })
  })
  await Promise.all(workers)
  const persisted = JSON.parse(readFileSync(indexPath, 'utf8'))
  assert.equal(Object.keys(persisted.owners).length, 32)
})

// 각 테스트 케이스마다 독립적인 디렉토리: source는 사용자의 원본 파일을, docs는 문서 저장소로 출력되는 디렉토리입니다.
function withDirs(run) {
  const root = mkdtempSync(join(tmpdir(), 'qwaudio-domain-'))
  try {
    const source = join(root, 'source')
    const docs = join(root, 'workspace', 'domain')
    writeFileSync(join(root, '.keep'), '')
    return run({ root, source, docs })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function sourceFile(root, name, content = '# 手册\n\n## 第一节\n内容\n') {
  const path = join(root, name)
  writeFileSync(path, content)
  return path
}

function library({ docs, root, ...rest } = {}) {
  return new KnowledgeLibrary({
    documentDirectory: docs,
    indexPath: root ? join(root, 'domain-index.json') : null,
    now: () => NOW,
    onWarning: () => {},
    ...rest,
  })
}

test('imports a local file into the shared workspace and returns its path', () => {
  withDirs(({ root, docs }) => {
    const source = sourceFile(root, '信用卡手册.md')
    const entry = library({ docs, root }).import({ ownerId: OWNER, sourcePath: source })
    assert.equal(entry.filename, '信用卡手册.md')
    assert.equal(entry.path, join(docs, '信用卡手册.md'))
    assert.equal(entry.source, source)
    assert.ok(entry.bytes > 0)
    // 파일 디스크 위치에 해당 파일이 실제로 존재해야 합니다 — 백엔드는 이 경로를 통해 파일을 읽습니다.
    assert.match(readFileSync(entry.path, 'utf8'), /第一节/)
  })
})

test('survives a restart through the index file', () => {
  withDirs(({ root, docs }) => {
    const source = sourceFile(root, '手册.md')
    library({ docs, root }).import({ ownerId: OWNER, sourcePath: source })
    const restored = library({ docs, root }).list(OWNER)
    assert.equal(restored.length, 1)
    assert.equal(restored[0].filename, '手册.md')
  })
})

test('re-importing the same file updates in place instead of piling up', () => {
  withDirs(({ root, docs }) => {
    const source = sourceFile(root, '手册.md')
    const first = library({ docs, root }).import({ ownerId: OWNER, sourcePath: source })

    // 사용자가 매뉴얼을 업데이트한 후 다시 실행하면 두 개의 항목이 생성되는 일반적인 동작은 아니므로 이를 하나로 통합해야 합니다.
    writeFileSync(source, '# 手册 v2\n\n## 新的一节\n内容\n')
    const shelf = library({ docs, root })
    const second = shelf.import({ ownerId: OWNER, sourcePath: source })
    assert.equal(shelf.list(OWNER).length, 1)
    assert.equal(second.id, first.id)
    assert.equal(second.filename, first.filename)
    assert.match(readFileSync(second.path, 'utf8'), /新的一节/)
  })
})

test('re-importing after a restart still recognises the same file', () => {
  withDirs(({ root, docs }) => {
    const source = sourceFile(root, '手册.md')
    library({ docs, root }).import({ ownerId: OWNER, sourcePath: source })
    // 지문은 인덱스와 함께 저장되어야 합니다. 그렇지 않으면 재시작 시 동일한 매뉴얼을 다시 수집하게 됩니다.
    const shelf = library({ docs, root })
    shelf.import({ ownerId: OWNER, sourcePath: source })
    assert.equal(shelf.list(OWNER).length, 1)
  })
})

test('drops the summary when the content changed', () => {
  withDirs(({ root, docs }) => {
    const source = sourceFile(root, '手册.md')
    const shelf = library({ docs, root })
    const entry = shelf.import({ ownerId: OWNER, sourcePath: source })
    shelf.attachSummary({
      ownerId: OWNER,
      id: entry.id,
      title: '旧标题',
      gist: '旧说明',
      sections: ['旧章节'],
    })
    assert.equal(shelf.get(OWNER, entry.id).summarised, true)

    writeFileSync(source, '# 完全不同的内容\n')
    const reimported = shelf.import({ ownerId: OWNER, sourcePath: source })
    // 내용이 변경되면 다시 요약해야 하므로 목록은 계속 이전 버전을 설명하게 됩니다.
    assert.equal(reimported.summarised, false)
  })
})

test('keeps two different files that share a name apart', () => {
  withDirs(({ root, docs }) => {
    // 사용자가 서로 다른 두 디렉토리에서 각각 'manual.md'라는 이름으로 파일을 가져옵니다.
    const dirA = join(root, 'a')
    const dirB = join(root, 'b')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    const first = join(dirA, '手册.md')
    const second = join(dirB, '手册.md')
    writeFileSync(first, '# 甲的手册\n')
    writeFileSync(second, '# 乙的手册\n')

    const shelf = library({ docs, root })
    const one = shelf.import({ ownerId: OWNER, sourcePath: first })
    const two = shelf.import({ ownerId: OWNER, sourcePath: second })

    assert.equal(shelf.list(OWNER).length, 2)
    assert.equal(one.filename, '手册.md')
    assert.equal(two.filename, '手册-2.md', '同名的第二份要自动错开')
    // 중요: 나중에 배치된 것은 먼저 배치된 것을 덮어쓰지 못함
    assert.match(readFileSync(one.path, 'utf8'), /甲的手册/)
    assert.match(readFileSync(two.path, 'utf8'), /乙的手册/)
  })
})

test('keeps case-insensitive document names and conversion targets separate after restart', () => {
  withDirs(({ root, docs }) => {
    const a = join(root, 'a')
    const b = join(root, 'b')
    mkdirSync(a)
    mkdirSync(b)
    const first = sourceFile(a, 'Guide.md', '# First document')
    const second = sourceFile(b, 'guide.md', '# Second document')
    const one = library({ docs, root }).import({ ownerId: OWNER, sourcePath: first })
    const shelf = library({ docs, root })
    const two = shelf.import({ ownerId: OWNER, sourcePath: second })
    assert.equal(two.filename, 'guide-2.md')
    assert.equal(readFileSync(one.path, 'utf8'), '# First document')
    assert.equal(readFileSync(two.path, 'utf8'), '# Second document')
    assert.equal(shelf.conversionTarget({ ownerId: OWNER, sourcePath: join(a, 'GUIDE.pdf') }).filename, 'GUIDE-3.md')
    shelf.remove({ ownerId: OWNER, id: one.id })
    assert.equal(readFileSync(two.path, 'utf8'), '# Second document')
    assert.equal(shelf.list(OWNER).length, 1)
  })
})

test('managed filenames also avoid Unicode-normalization collisions', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    shelf.import({ ownerId: OWNER, sourcePath: sourceFile(root, 'café.md') })
    assert.equal(shelf.uniqueFilename(OWNER, 'cafe\u0301.md'), 'cafe\u0301-2.md')
    assert.equal(shelf.conversionTarget({ ownerId: OWNER, sourcePath: 'CAFÉ.pdf' }).filename, 'CAFÉ-2.md')
  })
})

test('rejects what it cannot handle', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const reject = (sourcePath, code) => {
      assert.throws(
        () => shelf.import({ ownerId: OWNER, sourcePath }),
        error => error instanceof KnowledgeImportError && error.code === code,
        `${sourcePath} 应当以 ${code} 被拒`,
      )
    }
    reject(join(root, '不存在.md'), 'not_found')
    reject(root, 'not_a_file')

    const empty = join(root, '空.md')
    writeFileSync(empty, '')
    reject(empty, 'empty_file')

    // 진정으로 지원되지 않는 것: 텍스트도, 텍스트를 추출할 수 있는 문서도 아닌 경우
    const image = join(root, '照片.png')
    writeFileSync(image, 'not really a png')
    reject(image, 'unsupported_type')

    assert.throws(
      () => shelf.import({ ownerId: '', sourcePath: sourceFile(root, 'x.md') }),
      error => error.code === 'missing_owner',
    )
  })
})

test('rejects a file over the size limit', () => {
  withDirs(({ root, docs }) => {
    const big = join(root, '大手册.md')
    writeFileSync(big, 'x'.repeat(400))
    assert.throws(
      () => library({ docs, root, maxFileBytes: 100 })
        .import({ ownerId: OWNER, sourcePath: big }),
      error => error instanceof KnowledgeImportError && error.code === 'too_large',
    )
  })
})

// 경로 검증은 resolve 전에 빈 입력을 걸러내야 합니다: resolve('')는 프로세스 cwd를 반환하는데, 이는 존재하는 디렉토리이므로 statSync에서
// '파일이 아님'으로 거절될 때까지 진행됩니다. 사용자가 실제로 저지른 실수에 맞지 않는 에러 코드를 보게 됩니다.
test('rejects an empty path with invalid_path rather than not_a_file', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    for (const input of ['', '   ', null, undefined, '""', "''"]) {
      assert.throws(
        () => shelf.import({ ownerId: OWNER, sourcePath: input }),
        error => error instanceof KnowledgeImportError && error.code === 'invalid_path',
        `输入 ${JSON.stringify(input)} 应当报 invalid_path`,
      )
    }
  })
})

// WebUI 데이터베이스 진입은 '로컬 경로 붙여넣기'입니다. Windows 파일 탐색기의 '파일 주소 복사'는 따옴표가 포함됩니다; 브라우저나 일부 파일 관리자는
// file:// URL을 제공합니다. resolve 전에 따옴표를 제거해야 하며, 그렇지 않으면 상대경로의 일부로 인식됩니다.
test('imports Explorer-quoted paths and file URLs as the same local file', () => {
  withDirs(({ root, docs }) => {
    const source = sourceFile(root, '手册.md', '# pasted guide\n')
    const shelf = library({ docs, root })
    const quoted = shelf.import({ ownerId: OWNER, sourcePath: `"${source}"` })
    assert.equal(quoted.filename, '手册.md')
    assert.equal(quoted.source, source)
    assert.equal(readFileSync(quoted.path, 'utf8'), '# pasted guide\n')

    const other = sourceFile(root, 'another.md', '# file url\n')
    const viaUrl = library({ docs, root }).import({
      ownerId: OWNER,
      sourcePath: pathToFileURL(other).href,
    })
    assert.equal(viaUrl.filename, 'another.md')
    assert.equal(viaUrl.source, other)
    assert.equal(readFileSync(viaUrl.path, 'utf8'), '# file url\n')

    const spaced = sourceFile(root, 'My File.md', '# spaced\n')
    const viaQuotedUrl = library({ docs, root }).import({
      ownerId: OWNER,
      sourcePath: `"${pathToFileURL(spaced).href}"`,
    })
    assert.equal(viaQuotedUrl.filename, 'My File.md')
    assert.equal(readFileSync(viaQuotedUrl.path, 'utf8'), '# spaced\n')

    const pdf = join(root, '手册.pdf')
    writeFileSync(pdf, '%PDF-1.7 fake')
    assert.equal(classifySource(`"${pdf}"`), 'convertible')
    assert.equal(classifySource(`'${pdf}'`), 'convertible')
    assert.equal(
      shelf.conversionTarget({ ownerId: OWNER, sourcePath: `"${pdf}"` }).filename,
      '手册-2.md',
    )
  })
})

test('rejects root and malformed file URLs as invalid paths on every platform', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    // POSIX resolves file:// to /; Windows rejects its missing drive/share.
    // Neither identifies a file to import.
    for (const sourcePath of [
      'file://', 'file:///', '"file://"',
      'file:///invalid%ZZ.md', 'file:///encoded%2Fseparator.md', 'file://[invalid',
    ]) {
      assert.throws(
        () => shelf.import({ ownerId: OWNER, sourcePath }),
        error => error instanceof KnowledgeImportError && error.code === 'invalid_path',
        sourcePath,
      )
    }
    assert.throws(
      () => shelf.import({
        ownerId: OWNER,
        sourcePath: pathToFileURL(join(root, 'missing.md')).href,
      }),
      error => error instanceof KnowledgeImportError && error.code === 'not_found',
    )
    assert.equal(shelf.list(OWNER).length, 0)
  })
})

test('preserves spaces, Unicode and literal URL characters in pasted filenames', () => {
  withDirs(({ root, docs }) => {
    const source = sourceFile(root, '中文 #100%.md', '# literal filename\n')
    const shelf = library({ docs, root })
    for (const sourcePath of [source, `  '${source}'  `, `"${pathToFileURL(source).href}"`]) {
      const entry = shelf.import({ ownerId: OWNER, sourcePath })
      assert.equal(entry.source, source)
      assert.equal(readFileSync(entry.path, 'utf8'), '# literal filename\n')
    }
    assert.equal(shelf.list(OWNER).length, 1)
  })
})

// 루트 디렉토리 판별에는 parse().root를 사용하며 '/'를 하드코딩하지 않습니다. 윈도우의 루트는 'C:\' 또는 '\\server\share\'로,
// 슬래시를 고정하면 모든 경우를 처리할 수 없습니다. 여기서는 path.win32에 직접 맞춰 판별 기준을 검증합니다. POSIX 머신에서 import()를 실행해
// 윈도우 경로 의미를 재현하는 것은 불가능하기 때문입니다.
test('recognises a filesystem root on both path flavours', () => {
  const isRoot = (impl, input) => {
    const absolute = impl.resolve(input)
    return absolute === impl.parse(absolute).root
  }
  // Windows: 두 루트 모두 인식해야 합니다.
  assert.equal(isRoot(win32, 'C:\\'), true)
  assert.equal(isRoot(win32, '\\\\server\\share'), true)
  assert.equal(isRoot(win32, 'C:\\Users\\me\\manual.pdf'), false)
  // POSIX: 동작 불변
  assert.equal(isRoot(posix, '/'), true)
  assert.equal(isRoot(posix, '/tmp/manual.pdf'), false)
  // 고정된 '/' 판별 로직이 Windows 루트 디렉토리를 통과시켰으므로, 이 버그를 반드시 수정해야 합니다.
  assert.equal(win32.resolve('C:\\') === '/', false)
})

test('reports a clear error when no document directory is configured', () => {
  assert.throws(
    () => new KnowledgeLibrary().import({ ownerId: OWNER, sourcePath: '/tmp/x.md' }),
    error => error instanceof KnowledgeImportError && error.code === 'library_unavailable',
  )
})

test('attaches a summary and caps its fields', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const entry = shelf.import({
      ownerId: OWNER,
      sourcePath: sourceFile(root, '手册.md'),
    })
    const updated = shelf.attachSummary({
      ownerId: OWNER,
      id: entry.id,
      title: '标'.repeat(200),
      gist: '说'.repeat(200),
      sections: Array.from({ length: 30 }, (_, index) => `第 ${index} 节`),
    })
    assert.equal([...updated.title].length, KNOWLEDGE_LIMITS.MAX_TITLE_CHARS)
    assert.equal([...updated.gist].length, KNOWLEDGE_LIMITS.MAX_GIST_CHARS)
    assert.equal(updated.sections.length, KNOWLEDGE_LIMITS.MAX_SECTIONS)
    assert.equal(updated.summarised, true)
  })
})

test('keeps owners apart', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    shelf.import({ ownerId: 'a', sourcePath: sourceFile(root, 'a.md', '# 甲\n') })
    shelf.import({ ownerId: 'b', sourcePath: sourceFile(root, 'b.md', '# 乙\n') })
    assert.equal(shelf.list('a').length, 1)
    assert.equal(shelf.list('b').length, 1)
    assert.notEqual(shelf.list('a')[0].filename, shelf.list('b')[0].filename)
  })
})

test('removing a document deletes the copied file too', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const entry = shelf.import({
      ownerId: OWNER,
      sourcePath: sourceFile(root, '手册.md'),
    })
    const removed = shelf.remove({ ownerId: OWNER, id: entry.id })
    assert.equal(removed.id, entry.id)
    assert.equal(shelf.list(OWNER).length, 0)
    assert.throws(() => readFileSync(entry.path), /ENOENT/)
    // 사용자의 원본 파일은 절대 수정하면 안 됩니다.
    assert.ok(readFileSync(entry.source, 'utf8'))
    assert.equal(shelf.remove({ ownerId: OWNER, id: entry.id }), null)
  })
})

test('rejects imports at capacity without evicting records or copying files', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root, maxPerOwner: 2 })
    const entries = ['a.md', 'b.md'].map(name => shelf.import({
      ownerId: OWNER,
      sourcePath: sourceFile(root, name, `# ${name}\n`),
    }))
    const snapshot = readFileSync(join(root, 'domain-index.json'), 'utf8')
    const extra = sourceFile(root, 'c.md', '# c\n')
    const restored = library({ docs, root, maxPerOwner: 2 })
    assert.throws(
      () => restored.import({ ownerId: OWNER, sourcePath: extra }),
      error => error.code === 'library_full' && /2 份上限/.test(error.message),
    )
    assert.equal(readFileSync(join(root, 'domain-index.json'), 'utf8'), snapshot)
    assert.deepEqual(readdirSync(docs).sort(), ['a.md', 'b.md'])
    for (const entry of entries) {
      assert.ok(restored.get(OWNER, entry.id))
      assert.equal(readFileSync(entry.path, 'utf8'), `# ${entry.filename}\n`)
    }
    assert.equal(readFileSync(extra, 'utf8'), '# c\n')
  })
})

test('allows updates at capacity and new imports after explicit removal', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root, maxPerOwner: 1 })
    const source = sourceFile(root, 'a.md', '# first\n')
    const first = shelf.import({ ownerId: OWNER, sourcePath: source })
    writeFileSync(source, '# updated\n')
    const restored = library({ docs, root, maxPerOwner: 1 })
    assert.equal(restored.import({ ownerId: OWNER, sourcePath: source }).id, first.id)
    assert.equal(readFileSync(first.path, 'utf8'), '# updated\n')
    const duplicate = sourceFile(root, 'duplicate.md', '# updated\n')
    assert.equal(restored.import({ ownerId: OWNER, sourcePath: duplicate }).id, first.id)
    restored.remove({ ownerId: OWNER, id: first.id })
    const next = restored.import({ ownerId: OWNER, sourcePath: sourceFile(root, 'b.md', '# next\n') })
    assert.deepEqual(restored.list(OWNER).map(entry => entry.id), [next.id])
  })
})

test('preserves unindexed files when importing, converting and removing after restart', () => {
  withDirs(({ root, docs }) => {
    mkdirSync(docs, { recursive: true })
    // Retained copies from an older capacity eviction, or user-placed files.
    const retained = join(docs, 'Guide.md')
    writeFileSync(retained, '# retained original\n')
    const source = sourceFile(root, 'guide.md', '# new source\n')
    const first = library({ root, docs }).import({ ownerId: OWNER, sourcePath: source })
    assert.equal(first.filename, 'guide-2.md')
    const restored = library({ root, docs })
    assert.equal(restored.conversionTarget({ ownerId: OWNER, sourcePath: join(root, 'GUIDE.pdf') }).filename, 'GUIDE-3.md')
    restored.remove({ ownerId: OWNER, id: first.id })
    assert.equal(readFileSync(retained, 'utf8'), '# retained original\n')
    assert.equal(restored.conversionTarget({ ownerId: OWNER, sourcePath: join(root, 'Guide.pdf') }).filename, 'Guide-2.md')
    assert.equal(readFileSync(source, 'utf8'), '# new source\n')
  })
})

test('normalizes names of unindexed files and directories before allocating targets', () => {
  withDirs(({ root, docs }) => {
    mkdirSync(docs, { recursive: true })
    writeFileSync(join(docs, 'café.md'), '# preserved\n')
    mkdirSync(join(docs, 'CAFÉ-2.md'))
    const shelf = library({ root, docs })
    assert.equal(shelf.uniqueFilename(OWNER, join(root, 'cafe\u0301.md')), 'cafe\u0301-3.md')
    assert.equal(shelf.conversionTarget({ ownerId: OWNER, sourcePath: join(root, 'CAFÉ.pdf') }).filename, 'CAFÉ-3.md')
  })
})

test('does not overwrite a new file appearing after filename allocation', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ root, docs })
    const allocate = shelf.uniqueFilename.bind(shelf)
    shelf.uniqueFilename = (...args) => {
      const name = allocate(...args)
      mkdirSync(docs, { recursive: true })
      writeFileSync(join(docs, name), '# external file\n')
      return name
    }
    assert.throws(
      () => shelf.import({ ownerId: OWNER, sourcePath: sourceFile(root, 'guide.md', '# imported\n') }),
      error => error.code === 'copy_failed',
    )
    assert.equal(readFileSync(join(docs, 'guide.md'), 'utf8'), '# external file\n')
    assert.deepEqual(shelf.list(OWNER), [])
  })
})

test('readHead refuses a file that is actually binary', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const source = join(root, '伪装.md')
    writeFileSync(source, Buffer.from([0x23, 0x20, 0x00, 0x01, 0x02]))
    const entry = shelf.import({ ownerId: OWNER, sourcePath: source })
    // 확장명이 우리를 속였네요, NUL 바이트가 이 것이 사실은 바이너리임을 나타냅니다.
    assert.equal(shelf.readHead(entry, 100), '')
  })
})

test('readHead only reads the requested prefix', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const entry = shelf.import({
      ownerId: OWNER,
      sourcePath: sourceFile(root, '长文.md', '一'.repeat(500)),
    })
    assert.equal([...shelf.readHead(entry, 50)].length, 50)
  })
})

test('pendingSummary lists only the documents still lacking one', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const first = shelf.import({
      ownerId: OWNER,
      sourcePath: sourceFile(root, 'a.md', '# 甲\n'),
    })
    shelf.import({ ownerId: OWNER, sourcePath: sourceFile(root, 'b.md', '# 乙\n') })
    shelf.attachSummary({ ownerId: OWNER, id: first.id, title: '甲册', gist: '说明' })
    assert.deepEqual(
      shelf.pendingSummary(OWNER).map(item => item.filename),
      ['b.md'],
    )
  })
})

test('works with no index file at all', () => {
  withDirs(({ docs, root }) => {
    const shelf = library({ docs })
    const entry = shelf.import({
      ownerId: OWNER,
      sourcePath: sourceFile(root, '手册.md'),
    })
    assert.ok(entry.path)
    assert.equal(shelf.list(OWNER).length, 1)
    assert.equal(shelf.health().persistenceEnabled, false)
    assert.equal(shelf.health().configured, true)
  })
})

test('sanitises a hand-edited index instead of trusting it', () => {
  withDirs(({ root, docs }) => {
    const indexPath = join(root, 'domain-index.json')
    writeFileSync(indexPath, JSON.stringify({
      version: 1,
      owners: {
        [OWNER]: [
          { id: 'ok', path: join(docs, 'a.md'), filename: 'a.md', title: '甲册' },
          { id: '', path: join(docs, 'b.md'), filename: 'b.md' },
          { id: 'no-path', filename: 'c.md' },
          'not-an-object',
        ],
      },
    }))
    const restored = library({ docs, root }).list(OWNER)
    assert.deepEqual(restored.map(item => item.id), ['ok'])
  })
})

// PDF/Word 파일을 직접 수락하지는 않지만, '지원하지 않는 것'도 아님 — 먼저 백엔드로 보내 텍스트를 추출해야 함.
test('classifies a source into text, convertible or unsupported', () => {
  for (const name of ['a.md', 'a.TXT', 'a.csv', 'a.html']) {
    assert.equal(classifySource(name), 'text', name)
  }
  for (const name of ['a.pdf', 'a.PDF', 'a.docx', 'a.pptx', 'a.epub']) {
    assert.equal(classifySource(name), 'convertible', name)
  }
  // 이미지 및 오디오/비디오는 '텍스트 추출' 범주에 속하지 않으며, 모호하게 처리하면 모델이 생성한 설명만 되돌려받게 됩니다.
  for (const name of ['a.png', 'a.mp4', 'a.zip', 'a', '']) {
    assert.equal(classifySource(name), 'unsupported', name)
  }
})

test('tells a convertible file apart from an unsupported one when importing', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const pdf = join(root, '手册.pdf')
    writeFileSync(pdf, '%PDF-1.7 fake')
    assert.throws(
      () => shelf.import({ ownerId: OWNER, sourcePath: pdf }),
      error => error.code === 'needs_conversion',
      'PDF 应当被识别为「需要转换」而不是「不支持」',
    )

    const png = join(root, '图.png')
    writeFileSync(png, 'not really a png')
    assert.throws(
      () => shelf.import({ ownerId: OWNER, sourcePath: png }),
      error => error.code === 'unsupported_type',
    )
  })
})

test('allocates a markdown target for a convertible file without creating it', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    const target = shelf.conversionTarget({
      ownerId: OWNER,
      sourcePath: join(root, '信用卡手册.pdf'),
    })
    assert.equal(target.filename, '信用卡手册.md')
    assert.equal(target.path, join(docs, '信用卡手册.md'))
    // 이름만 지정: 백엔드가 실패할 수 있으므로, 아무것도 없는 것보다 빈 파일을 두는 것이 낫다.
    assert.throws(() => readFileSync(target.path), /ENOENT/)
  })
})

test('a conversion target never collides with an existing document', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    shelf.import({ ownerId: OWNER, sourcePath: sourceFile(root, '手册.md', '# 已有\n') })
    const target = shelf.conversionTarget({
      ownerId: OWNER,
      sourcePath: join(root, 'elsewhere', '手册.pdf'),
    })
    assert.equal(target.filename, '手册-2.md', '不能覆盖已收录的同名文档')
  })
})

test('adopts a completed conversion without creating a duplicate library file', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ root, docs })
    const target = shelf.conversionTarget({ ownerId: OWNER, sourcePath: join(root, '手册.pdf') })
    mkdirSync(docs, { recursive: true })
    writeFileSync(target.path, '# converted\n')
    const entry = shelf.import({ ownerId: OWNER, sourcePath: target.path })
    assert.equal(entry.path, target.path)
    assert.deepEqual(readdirSync(docs), ['手册.md'])
    assert.equal(shelf.import({ ownerId: OWNER, sourcePath: target.path }).id, entry.id)
  })
})

test('refuses conversion at capacity before any output is written', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ root, docs, maxPerOwner: 1 })
    shelf.import({ ownerId: OWNER, sourcePath: sourceFile(root, 'old.md') })
    assert.throws(
      () => shelf.conversionTarget({ ownerId: OWNER, sourcePath: join(root, 'new.pdf') }),
      error => error.code === 'library_full',
    )
    assert.deepEqual(readdirSync(docs), ['old.md'])
  })
})

test('reuses a conversion target when the original document is imported again', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root, maxPerOwner: 1 })
    const pdf = join(root, '手册.pdf')
    writeFileSync(pdf, '%PDF-1.7 fake')
    const first = shelf.conversionTarget({ ownerId: OWNER, sourcePath: pdf })
    mkdirSync(docs, { recursive: true })
    writeFileSync(first.path, '# converted v1\n')
    const entry = shelf.import({
      ownerId: OWNER,
      sourcePath: first.path,
      originalSource: pdf,
    })
    assert.equal(entry.filename, '手册.md')
    assert.equal(shelf.list(OWNER).length, 1)

    const again = shelf.conversionTarget({ ownerId: OWNER, sourcePath: pdf })
    assert.equal(again.filename, first.filename)
    assert.equal(again.path, first.path)
    writeFileSync(again.path, '# converted v2\n')
    const updated = shelf.import({
      ownerId: OWNER,
      sourcePath: again.path,
      originalSource: pdf,
    })
    assert.equal(updated.id, entry.id)
    assert.equal(updated.source, pdf)
    assert.equal(shelf.list(OWNER).length, 1)
    assert.deepEqual(readdirSync(docs), ['手册.md'])
    assert.equal(readFileSync(entry.path, 'utf8'), '# converted v2\n')
  })
})

test('refuses to allocate a target for something not convertible', () => {
  withDirs(({ root, docs }) => {
    const shelf = library({ docs, root })
    for (const name of ['已经是文本.md', '图.png']) {
      assert.throws(
        () => shelf.conversionTarget({ ownerId: OWNER, sourcePath: join(root, name) }),
        error => error.code === 'not_convertible',
        name,
      )
    }
  })
})
