import DOMPurify from 'dompurify'
import { marked } from 'marked'

export type ReleaseNotesLanguage = 'zh' | 'en' | 'all'

export interface ReleaseNotesSelection {
  readonly language: ReleaseNotesLanguage
  readonly markdown: string
}

const chineseLanguageMarker = /<a\s+id=["'](?:chinese-version|chinese|zh-version)["'][^>]*><\/a>/i
const chineseHeadingMarker = /(?:^|\n)#{1,6}\s*(?:中文版本|中文版|Chinese version)\b/i
const englishLanguageMarker = /<a\s+id=["'](?:english-version|english|en-version)["'][^>]*><\/a>/i
const englishHeadingMarker = /(?:^|\n)#{1,6}\s*(?:英文版本|英文版|English version)\b/i

function normalizeMarkdown(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : ''
}

function markerIndex(markdown: string, marker: RegExp): number {
  const match = marker.exec(markdown)
  if (!match) return -1
  const leadingLineBreak = match[0].startsWith('\n') ? 1 : 0
  return match.index + leadingLineBreak
}

function findLanguageStart(markdown: string, language: Exclude<ReleaseNotesLanguage, 'all'>): number {
  const markers = language === 'zh'
    ? [chineseLanguageMarker, chineseHeadingMarker]
    : [englishLanguageMarker, englishHeadingMarker]
  const indexes = markers.map((marker) => markerIndex(markdown, marker)).filter((index) => index >= 0)
  return indexes.length ? Math.min(...indexes) : -1
}

function hasLanguageContent(markdown: string, language: Exclude<ReleaseNotesLanguage, 'all'>): boolean {
  if (language === 'zh') return /[\u3400-\u9fff]/u.test(markdown)
  return /[A-Za-z]/u.test(markdown)
}

function removeLanguageNavigation(markdown: string): string {
  return markdown
    .replace(/<a\s+id=["'](?:chinese-version|chinese|zh-version|english-version|english|en-version)["'][^>]*><\/a>/gi, '')
    .replace(/^\s*\[[^\]]*(?:中文|Chinese|英文|English)[^\]]*\]\([^)]*\)\s*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Release 说明通常由英文区块和中文区块拼接而成，优先使用明确的锚点或标题识别边界。
 * 识别不完整时返回全部内容，避免误删发布说明。
 */
export function selectReleaseNotes(value: unknown, locale: string): ReleaseNotesSelection {
  const markdown = normalizeMarkdown(value)
  if (!markdown) return { language: 'all', markdown: '' }

  const preferredLanguage: Exclude<ReleaseNotesLanguage, 'all'> = locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const chineseStart = findLanguageStart(markdown, 'zh')
  const englishStart = findLanguageStart(markdown, 'en')

  if (chineseStart < 0 && englishStart < 0) {
    return { language: 'all', markdown }
  }

  let selected = ''
  if (chineseStart >= 0 && englishStart >= 0) {
    if (preferredLanguage === 'zh') {
      selected = chineseStart < englishStart
        ? markdown.slice(chineseStart, englishStart)
        : markdown.slice(chineseStart)
    } else {
      selected = englishStart < chineseStart
        ? markdown.slice(englishStart, chineseStart)
        : markdown.slice(englishStart)
    }
  } else if (preferredLanguage === 'zh' && chineseStart >= 0) {
    selected = markdown.slice(chineseStart)
  } else if (preferredLanguage === 'en' && chineseStart >= 0) {
    selected = markdown.slice(0, chineseStart)
  } else if (preferredLanguage === 'en' && englishStart >= 0) {
    selected = markdown.slice(englishStart)
  } else if (preferredLanguage === 'zh' && englishStart >= 0) {
    selected = markdown.slice(0, englishStart)
  }

  const cleanedSelection = removeLanguageNavigation(selected)
  if (!cleanedSelection || !hasLanguageContent(cleanedSelection, preferredLanguage)) {
    return { language: 'all', markdown }
  }

  return { language: preferredLanguage, markdown: cleanedSelection }
}

export function renderReleaseNotesMarkdown(value: unknown): string {
  const markdown = normalizeMarkdown(value)
  if (!markdown) return ''

  const html = marked.parse(markdown, { gfm: true, breaks: false })
  return DOMPurify.sanitize(String(html), {
    ALLOWED_TAGS: [
      'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'hr', 'img', 'li', 'ol', 'p', 'pre', 's', 'strong', 'sub', 'sup', 'table', 'tbody',
      'td', 'tfoot', 'th', 'thead', 'tr', 'ul'
    ],
    ALLOWED_ATTR: ['align', 'alt', 'colspan', 'height', 'href', 'rel', 'rowspan', 'src', 'start', 'target', 'title', 'width'],
    FORBID_TAGS: ['button', 'embed', 'form', 'iframe', 'input', 'object', 'script', 'style', 'textarea'],
  })
}
