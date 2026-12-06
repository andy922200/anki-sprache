// An article ahead of its lemma, with the space it needs: "der " / "la ", but "l'" is joined directly.
export function articlePrefix(article: string | null): string {
  if (!article) return ''
  return article.endsWith("'") ? article : `${article} `
}
