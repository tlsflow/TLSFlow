import { describe, expect, it } from 'vitest'
import { renderReleaseNotesMarkdown, selectReleaseNotes } from '@/utils/release-notes-markdown'

const bilingualRelease = [
  '<!-- internal review note -->',
  '# TLSFlow v1.0.1',
  '[中文版本 / Chinese version](#chinese-version)',
  '',
  '## Highlights',
  '',
  '- Added release channel checks.',
  '- Improved update reporting.',
  '',
  '<a id="chinese-version"></a>',
  '## 中文版本',
  '',
  '### 主要变化',
  '',
  '- 新增版本通道检查。',
  '- 改进更新状态展示。',
].join('\n')

describe('release notes markdown', () => {
  it('按中文界面选择中文区块并保留 Markdown 结构', () => {
    const result = selectReleaseNotes(bilingualRelease, 'zh-CN')

    expect(result.language).toBe('zh')
    expect(result.markdown).toContain('## 中文版本')
    expect(result.markdown).toContain('- 新增版本通道检查。')
    expect(result.markdown).not.toContain('## Highlights')
    expect(renderReleaseNotesMarkdown(result.markdown)).toContain('<h2>中文版本</h2>')
  })

  it('按非中文界面选择英文区块并移除语言导航链接', () => {
    const result = selectReleaseNotes(bilingualRelease, 'en-US')

    expect(result.language).toBe('en')
    expect(result.markdown).toContain('## Highlights')
    expect(result.markdown).not.toContain('中文版本 / Chinese version')
    expect(result.markdown).not.toContain('## 中文版本')
  })

  it('无法识别语言边界时回退到完整 release', () => {
    const result = selectReleaseNotes('# Release\n\nEnglish and 中文内容混合。', 'zh-CN')

    expect(result.language).toBe('all')
    expect(result.markdown).toContain('English and 中文内容混合。')
  })

  it('清理不安全 HTML，同时保留 Markdown 生成的内容', () => {
    const html = renderReleaseNotesMarkdown('# Title\n\n<script>alert(1)</script>\n\n**Safe**')

    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('<strong>Safe</strong>')
    expect(html).not.toContain('<script>')
  })
})
