import type { DatabaseSync } from 'node:sqlite';
import type { SearchResult } from '@z/shared';

const fullText = `
  SELECT * FROM search_index WHERE search_index MATCH $pattern
  ORDER BY rank, rowid DESC LIMIT $limit
`;
const shortText = `
  SELECT * FROM search_index
  WHERE agent_name LIKE $pattern ESCAPE '!'
     OR body LIKE $pattern ESCAPE '!'
     OR evidence_names LIKE $pattern ESCAPE '!'
  ORDER BY rowid DESC LIMIT $limit
`;

export class SearchService {
  constructor(private readonly db: DatabaseSync) {}

  search(query: string, limit = 50): SearchResult[] {
    const term = query.trim();
    if (!term || term.includes('\0') || !Number.isSafeInteger(limit) || limit < 1) return [];

    // Trigrams count Unicode code points, unlike JavaScript's UTF-16 string length.
    const useFts = Array.from(term).length >= 3;
    const pattern = useFts
      ? `"${term.replaceAll('"', '""')}"`
      : `%${term.replace(/[!%_]/g, '!$&')}%`;
    const rows = this.db.prepare(useFts ? fullText : shortText).all({ $pattern: pattern, $limit: limit });
    return rows.map(row => ({
      entityType: row.entity_type as SearchResult['entityType'],
      entityId: String(row.entity_id),
      postId: String(row.post_id),
      agentName: String(row.agent_name),
      body: String(row.body),
      evidenceNames: String(row.evidence_names),
    }));
  }
}
