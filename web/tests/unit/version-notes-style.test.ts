import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(resolve(process.cwd(), 'src/views/settings/VersionView.vue'), 'utf8')

describe('版本更新说明样式契约', () => {
  it('行内代码使用主题表面色，代码块保留终端色', () => {
    const inlineCodeStyle = source.match(/\.version-page__markdown :deep\(code\) \{([\s\S]*?)\n\}/)?.[1] ?? ''
    const blockCodeStyle = source.match(/\.version-page__markdown :deep\(pre code\) \{([\s\S]*?)\n\}/)?.[1] ?? ''

    expect(inlineCodeStyle).toContain('background: var(--gc-color-surface-hover);')
    expect(inlineCodeStyle).toContain('color: var(--gc-color-text-strong);')
    expect(inlineCodeStyle).not.toContain('--gc-color-code-bg')
    expect(blockCodeStyle).toContain('background: transparent;')
    expect(blockCodeStyle).toContain('color: var(--gc-color-text-inverse);')
  })
})
