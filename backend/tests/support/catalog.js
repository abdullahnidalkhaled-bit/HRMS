// A normalized SNAPSHOT of the catalog of one PostgreSQL schema: what the schema IS, object by object - tables, columns (in order), constraints, indexes, triggers, functions (with an MD5
// of the body), enums, extensions, privileges (tables, columns, functions, schema, default privileges) and comments. Two schemas with the same snapshot have the same structure,
// the same guards and the same privileges. It is how the tests prove that the baseline migration equals the 29 migrations it replaced, and that adopting it changes no object.
//
//   const snapshot = await catalog.snapshot((sql) => h.sql(sql), schemaName)    // every category is an array of strings; compare them as sets (or in order, they are sorted)
//
// The name of the schema is removed from every definition (and so is "public.", where pg_trgm lives), so two different schemas compare equal when they hold the same objects.
const CATEGORIES = ["tables", "columns", "constraints", "indexes", "triggers", "functions", "enums", "extensions", "table_acl", "column_acl", "function_acl", "schema_acl", "default_acl", "comments"];

async function snapshot(query, schema) {
  const quoted = schema.replaceAll("'", "''");
  const ns = `'${quoted}'::regnamespace`;
  const norm = (text) => String(text ?? "").replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, "").replaceAll("public.", "").replace(/\s+/g, " ").trim();
  const out = {};

  out.tables = (await query(`SELECT c.relname n, c.relkind k, pg_get_userbyid(c.relowner) owner, c.relrowsecurity rls FROM pg_class c WHERE c.relnamespace = ${ns} AND c.relkind IN ('r','p','S','v','m','f') ORDER BY 1`)).map(
    (r) => `${r.n}|${r.k}|${r.owner}|rls=${r.rls}`,
  );
  const columns = await query(
    `SELECT c.relname t, a.attnum, a.attname n, format_type(a.atttypid, a.atttypmod) ty, a.attnotnull nn, pg_get_expr(d.adbin, d.adrelid) def, a.attidentity idn, a.attgenerated gen, a.attcollation::regcollation::text coll
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relnamespace = ${ns} AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`,
  );
  out.columns = columns.map((r, i) => norm(`${r.t}.${r.n} #${columns.slice(0, i).filter((x) => x.t === r.t).length + 1} ${r.ty} notnull=${r.nn} default=${r.def} identity=${r.idn} generated=${r.gen} collation=${r.coll}`));
  out.constraints = (
    await query(
      `SELECT c.relname t, k.conname n, k.contype ty, pg_get_constraintdef(k.oid) def, k.condeferrable d, k.condeferred dd, k.convalidated v FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid WHERE k.connamespace = ${ns} ORDER BY 1, 2`,
    )
  ).map((r) => norm(`${r.t}.${r.n} [${r.ty}] ${r.def} deferrable=${r.d} deferred=${r.dd} validated=${r.v}`));
  out.indexes = (await query(`SELECT tablename t, indexname n, indexdef def FROM pg_indexes WHERE schemaname = '${quoted}' ORDER BY 1, 2`)).map((r) => norm(`${r.t}.${r.n}: ${r.def}`));
  out.triggers = (
    await query(
      `SELECT c.relname t, g.tgname n, g.tgenabled en, pg_get_triggerdef(g.oid) def FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE c.relnamespace = ${ns} AND NOT g.tgisinternal ORDER BY 1, 2`,
    )
  ).map((r) => norm(`${r.t}.${r.n} enabled=${r.en}: ${r.def}`));
  out.functions = (
    await query(
      `SELECT p.proname n, pg_get_function_identity_arguments(p.oid) args, pg_get_function_result(p.oid) res, p.prosecdef sd, p.provolatile vol, p.proparallel par, (SELECT lanname FROM pg_language WHERE oid = p.prolang) lang,
              pg_get_userbyid(p.proowner) owner, p.proconfig cfg, md5(p.prosrc) src
         FROM pg_proc p WHERE p.pronamespace = ${ns} AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') ORDER BY 1, 2`,
    )
  ).map((r) => norm(`${r.n}(${r.args}) -> ${r.res} lang=${r.lang} secdef=${r.sd} vol=${r.vol} parallel=${r.par} owner=${r.owner} config=${JSON.stringify(r.cfg)} src=${r.src}`));
  out.enums = (
    await query(`SELECT t.typname n, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) labels FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typnamespace = ${ns} GROUP BY 1 ORDER BY 1`)
  ).map((r) => `${r.n}: ${r.labels}`);
  out.extensions = (await query(`SELECT extname n, extversion v, extnamespace::regnamespace::text s FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY 1`)).map((r) => `${r.n} ${r.v} in ${r.s === schema ? "<schema>" : r.s}`);
  out.table_acl = (await query(`SELECT c.relname n, c.relacl::text acl FROM pg_class c WHERE c.relnamespace = ${ns} AND c.relkind = 'r' ORDER BY 1`)).map((r) => `${r.n}: ${r.acl === null ? "(default: owner only)" : r.acl}`);
  out.column_acl = (
    await query(`SELECT c.relname t, a.attname n, a.attacl::text acl FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = ${ns} AND a.attacl IS NOT NULL ORDER BY 1, 2`)
  ).map((r) => `${r.t}.${r.n}: ${r.acl}`);
  out.function_acl = (
    await query(`SELECT p.proname n, p.proacl::text acl FROM pg_proc p WHERE p.pronamespace = ${ns} AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') ORDER BY 1`)
  ).map((r) => `${r.n}: ${r.acl}`);
  out.schema_acl = (await query(`SELECT nspacl::text acl FROM pg_namespace WHERE oid = ${ns}`)).map((r) => `<schema>: ${r.acl}`);
  out.default_acl = (await query(`SELECT defaclobjtype t, defaclacl::text acl FROM pg_default_acl WHERE defaclnamespace = ${ns} ORDER BY 1`)).map((r) => `${r.t}: ${r.acl}`);
  out.comments = (
    await query(
      `SELECT pg_describe_object(d.classoid, d.objoid, d.objsubid) o, d.description FROM pg_description d WHERE pg_describe_object(d.classoid, d.objoid, d.objsubid) LIKE '%${quoted}.%' ORDER BY 1`,
    )
  ).map((r) => norm(`${r.o}: ${r.description}`));
  return out;
}

module.exports = { snapshot, CATEGORIES };
