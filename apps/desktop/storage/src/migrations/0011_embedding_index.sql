-- 0011_embedding_index.sql (schema version 11)
--
-- Embedding writes update `data`, which used to fire the unconditional
-- `AFTER UPDATE OF data` trigger and re-tokenise the entire chunk (or the
-- Memory title+content) into FTS5. A backfill therefore cost one full FTS
-- rewrite per row even though the searchable text had not changed.
--
-- SQLite cannot alter a trigger in place, so each one is dropped and recreated
-- with a `WHEN` guard. Running this file again is safe: `DROP TRIGGER IF
-- EXISTS`, `CREATE TRIGGER`, and `CREATE INDEX IF NOT EXISTS` are all
-- idempotent.
--
-- The generated columns these indexes cover (`knowledge.doc_id`,
-- `knowledge.embedding_model`, `memories.embedding_model`) are added by
-- `ensure_search_columns` before this step runs.

DROP TRIGGER IF EXISTS knowledge_search_au;
CREATE TRIGGER knowledge_search_au
AFTER UPDATE OF data ON knowledge
WHEN json_extract(old.data, '$.text') IS NOT json_extract(new.data, '$.text')
BEGIN
    DELETE FROM knowledge_search WHERE knowledge_id = old.id;
    INSERT INTO knowledge_search(text, knowledge_id, doc_id, filename)
    SELECT json_extract(new.data, '$.text'), new.id,
           COALESCE(json_extract(new.data, '$.docId'), ''),
           COALESCE(json_extract(new.data, '$.filename'), 'document')
    WHERE COALESCE(json_extract(new.data, '$.text'), '') <> '';
END;

DROP TRIGGER IF EXISTS memory_search_au;
CREATE TRIGGER memory_search_au
AFTER UPDATE OF data ON memories
WHEN json_extract(old.data, '$.title') IS NOT json_extract(new.data, '$.title')
  OR json_extract(old.data, '$.content') IS NOT json_extract(new.data, '$.content')
BEGIN
    DELETE FROM memory_search WHERE memory_id = old.id;
    INSERT INTO memory_search(text, memory_id)
    SELECT COALESCE(json_extract(new.data, '$.title'), '') || ' ' ||
           COALESCE(json_extract(new.data, '$.content'), ''),
           new.id
    WHERE COALESCE(json_extract(new.data, '$.title'), '') || ' ' ||
          COALESCE(json_extract(new.data, '$.content'), '') <> '';
END;

CREATE INDEX IF NOT EXISTS knowledge_doc_id_idx
    ON knowledge(doc_id);
CREATE INDEX IF NOT EXISTS knowledge_embedding_model_idx
    ON knowledge(embedding_model);
CREATE INDEX IF NOT EXISTS memories_embedding_model_idx
    ON memories(embedding_model);
