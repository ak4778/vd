#include "data_source.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <math.h>

#if defined(_WIN32) || defined(_WIN64)
#include <windows.h>
#else
#include <pthread.h>
#endif

#include "libpq-fe.h"

#define MAX_SQL_LEN           2048
#define MAX_WHERE_LEN         1024
#define MAX_BIND_PARAMS        64
#define MAX_TOKENS_PER_FILTER  16
#define MAX_NODE_BUFFER_SIZE  1024

// Cross-platform mutex (same model as sqlite_driver: one global connection
// guarded by a single mutex; libpq connections are not thread-safe)
//
// pg_ensure_connected_locked() is invoked on every lock acquisition so a
// connection dropped by the server (pg_terminate_backend, network blip,
// PG restart) is transparently re-established instead of leaving every
// query failing with "no connection to the server" until a manual restart.
static void pg_ensure_connected_locked(void);

#if defined(_WIN32) || defined(_WIN64)
static CRITICAL_SECTION s_pg_mutex;
static int s_mutexes_initialized = 0;

static void pg_mutex_init(void) {
  if (!s_mutexes_initialized) {
    InitializeCriticalSection(&s_pg_mutex);
    s_mutexes_initialized = 1;
  }
}
static void pg_mutex_lock(void) {
  EnterCriticalSection(&s_pg_mutex);
  pg_ensure_connected_locked();
}
static void pg_mutex_unlock(void) { LeaveCriticalSection(&s_pg_mutex); }
#else
static pthread_mutex_t s_pg_mutex = PTHREAD_MUTEX_INITIALIZER;
static void pg_mutex_init(void) { (void)0; }
static void pg_mutex_lock(void) {
  pthread_mutex_lock(&s_pg_mutex);
  pg_ensure_connected_locked();
}
static void pg_mutex_unlock(void) { pthread_mutex_unlock(&s_pg_mutex); }
#endif

static PGconn *s_conn = NULL;
// Connection string captured by pg_init(); used to rebuild a dropped connection.
static char s_conninfo[1024] = {0};
static int s_reconnect_count = 0;

// Must be called with s_pg_mutex held (pg_mutex_lock does it automatically).
// No-op until pg_init() has both stored the conninfo and opened s_conn, so
// pg_init() itself keeps full control of the initial connect.
//
// Recovery strategy: PQreset() first (reuses the same PGconn, identity and
// options preserved). If the reset fails, open a brand-new connection and
// swap it in. On total failure the old (dead) handle is kept so that later
// lock acquisitions keep retrying — early `s_conn == NULL` guards in the
// query functions still mean "never initialised", not "currently down".
static void pg_ensure_connected_locked(void) {
  if (s_conninfo[0] == '\0' || s_conn == NULL) return;
  if (PQstatus(s_conn) == CONNECTION_OK) return;

  char cause[256];
  snprintf(cause, sizeof(cause), "%s", PQerrorMessage(s_conn));
  // Trim trailing newline for tidier logs
  size_t cl = strlen(cause);
  while (cl > 0 && (cause[cl - 1] == '\n' || cause[cl - 1] == '\r')) cause[--cl] = '\0';
  fprintf(stderr, "PG connection lost (%s); reconnecting...\n", cause);

  PQreset(s_conn);
  if (PQstatus(s_conn) != CONNECTION_OK) {
    PGconn *fresh = PQconnectdb(s_conninfo);
    if (fresh != NULL && PQstatus(fresh) == CONNECTION_OK) {
      PQfinish(s_conn);
      s_conn = fresh;
    } else {
      fprintf(stderr, "PG reconnect failed: %s\n",
              fresh != NULL ? PQerrorMessage(fresh) : "out of memory");
      if (fresh != NULL) PQfinish(fresh);
      return;  // keep the old handle so the next request retries
    }
  }

  // Same invariant as pg_init(): UTF-8 client encoding for CJK round-trips.
  PGresult *res = PQexec(s_conn, "SET client_encoding TO 'UTF8'");
  PQclear(res);
  s_reconnect_count++;
  fprintf(stderr, "PG reconnected OK (reconnect #%d)\n", s_reconnect_count);
}

static int count_commas(const char *str) {
  if (str == NULL || *str == '\0') return 0;
  int count = 1;
  for (const char *p = str; *p != '\0'; p++) {
    if (*p == ',') count++;
  }
  return count;
}

struct param_list {
  char *values[MAX_BIND_PARAMS];
  int lens[MAX_BIND_PARAMS];
  int is_null[MAX_BIND_PARAMS];
  int count;
};

static void plist_init(struct param_list *pl) {
  memset(pl, 0, sizeof(*pl));
}

// 返回本次参数的 1-based 序号（即 $n 的 n），失败返回 -1。
// 参数添加顺序与占位符编号天然单调一致，调用处用返回值拼 "$n"。
static int plist_add_text(struct param_list *pl, const char *text) {
  if (pl->count >= MAX_BIND_PARAMS) return -1;
  pl->values[pl->count] = text ? strdup(text) : NULL;
  pl->lens[pl->count] = text ? (int) strlen(text) : 0;
  pl->is_null[pl->count] = (text == NULL);
  pl->count++;
  return pl->count;
}

static void plist_free(struct param_list *pl) {
  for (int i = 0; i < pl->count; i++) {
    if (pl->values[i] != NULL) {
      free(pl->values[i]);
      pl->values[i] = NULL;
    }
  }
  pl->count = 0;
}

// PQexecParams 的参数值直接来自 param_list（text 格式，NULL 元素即 SQL NULL）
static PGresult *pg_exec_params_locked(const char *sql,
                                       const struct param_list *pl) {
  return PQexecParams(s_conn, sql, pl->count, NULL,
                      (const char *const *) pl->values, NULL, NULL, 0);
}

static int add_filter_in(char *where, int where_len, int pos, const char *col,
                        const char *values, int has_value, struct param_list *params) {
  // has_value=0：参数未出现在 URL，跳过过滤
  if (!has_value) return pos;
  // has_value=1 且 values 为空字符串：用户取消了全部选择，返回 0 条（1=0 永假条件）
  if (values == NULL || *values == '\0') {
    pos += snprintf(where + pos, (size_t)(where_len - pos), "%s1=0",
                    pos > 0 ? " AND " : "");
    return pos;
  }

  int n = count_commas(values);
  if (n > MAX_TOKENS_PER_FILTER) n = MAX_TOKENS_PER_FILTER;

  if (n == 1) {
    int idx = plist_add_text(params, values);
    if (idx < 0) return pos;
    pos += snprintf(where + pos, (size_t)(where_len - pos), "%s%s = $%d",
                    pos > 0 ? " AND " : "", col, idx);
  } else {
    pos += snprintf(where + pos, (size_t)(where_len - pos), "%s%s IN (",
                    pos > 0 ? " AND " : "", col);
    char *copy = strdup(values);
    char *saveptr = NULL;
    char *t = strtok_r(copy, ",", &saveptr);
    int idx = 0;
    while (t != NULL && idx < n) {
      int pidx = plist_add_text(params, t);
      if (pidx > 0) {
        if (idx > 0) pos += snprintf(where + pos, (size_t)(where_len - pos), ", ");
        pos += snprintf(where + pos, (size_t)(where_len - pos), "$%d", pidx);
        idx++;
      }
      t = strtok_r(NULL, ",", &saveptr);
    }
    free(copy);
    pos += snprintf(where + pos, (size_t)(where_len - pos), ")");
  }
  return pos;
}

static int build_where_sql(struct ds_query *query, char *where, int where_len,
                           struct param_list *params) {
  int pos = 0;

  pos = add_filter_in(where, where_len, pos, "isOnline", query->isOnline,
                      query->has_isOnline, params);
  pos = add_filter_in(where, where_len, pos, "cameraType", query->cameraType,
                      query->has_cameraType, params);

  // has_operation=0：参数未出现，跳过
  if (query->has_operation) {
    // has_operation=1 且值为空：用户取消了全部选择，返回 0 条
    if (query->operation == NULL || query->operation[0] == '\0') {
      pos += snprintf(where + pos, (size_t)(where_len - pos), "%s1=0",
                      pos > 0 ? " AND " : "");
    } else {
      char *copy = strdup(query->operation);
      char *saveptr = NULL;
      char *t = strtok_r(copy, ",", &saveptr);

      pos += snprintf(where + pos, (size_t)(where_len - pos), "%s(",
                      pos > 0 ? " AND " : "");

      int idx = 0;
      while (t != NULL) {
        if (idx > 0) pos += snprintf(where + pos, (size_t)(where_len - pos), " OR ");
        if (strcmp(t, "0") == 0) {
          pos += snprintf(where + pos, (size_t)(where_len - pos),
                           "(operation IS NULL OR operation = '')");
        } else {
          int pidx = plist_add_text(params, t);
          if (pidx > 0) {
            pos += snprintf(where + pos, (size_t)(where_len - pos), "operation = $%d", pidx);
          }
        }
        t = strtok_r(NULL, ",", &saveptr);
        idx++;
      }
      free(copy);
      pos += snprintf(where + pos, (size_t)(where_len - pos), ")");
    }
  }

  if (query->keyword != NULL && query->keyword[0] != '\0') {
    char like_pattern[MAX_NODE_BUFFER_SIZE];
    snprintf(like_pattern, sizeof(like_pattern), "%%%s%%", query->keyword);

    int base = params->count + 1;
    plist_add_text(params, like_pattern);
    plist_add_text(params, like_pattern);
    plist_add_text(params, like_pattern);
    plist_add_text(params, like_pattern);
    plist_add_text(params, like_pattern);

    pos += snprintf(where + pos, (size_t)(where_len - pos),
                     "%s(id LIKE $%d OR name LIKE $%d OR channelCode LIKE $%d"
                     " OR P1 LIKE $%d OR P4 LIKE $%d)",
                     pos > 0 ? " AND " : "",
                     base, base + 1, base + 2, base + 3, base + 4);
  }

  return pos;
}

static int pg_init(const char *conninfo) {
  pg_mutex_init();

  // Remember the connection string so pg_ensure_connected_locked() can rebuild
  // the connection after the server drops it (must be set before the initial
  // connect so a later reconnect never races with an empty value).
  snprintf(s_conninfo, sizeof(s_conninfo), "%s", conninfo != NULL ? conninfo : "");

  pg_mutex_lock();
  // 空连接串 → libpq 回退标准 PG* 环境变量 / 默认（localhost:5432, 同名库和用户）
  s_conn = PQconnectdb(conninfo != NULL ? conninfo : "");
  if (s_conn == NULL || PQstatus(s_conn) != CONNECTION_OK) {
    fprintf(stderr, "Cannot connect to PostgreSQL: %s\n",
            s_conn != NULL ? PQerrorMessage(s_conn) : "out of memory");
    if (s_conn != NULL) PQfinish(s_conn);
    s_conn = NULL;
    pg_mutex_unlock();
    return -1;
  }

  // 服务器 JSON/SQLite 路径均为 UTF-8，统一客户端编码避免 CJK 乱码
  PGresult *res = PQexec(s_conn, "SET client_encoding TO 'UTF8'");
  if (res == NULL || PQresultStatus(res) != PGRES_COMMAND_OK) {
    fprintf(stderr, "SET client_encoding failed: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    PQfinish(s_conn);
    s_conn = NULL;
    pg_mutex_unlock();
    return -1;
  }
  PQclear(res);

  // 表结构与 sqlite_driver 完全同构（10 列 TEXT，id 主键）。
  // 不带引号的标识符被 PG 折叠为小写——所有查询同样不带引号，
  // 读取按索引取列，大小写无影响。
  const char *create_table =
      "CREATE TABLE IF NOT EXISTS nodes ("
      "id TEXT PRIMARY KEY,"
      "name TEXT,"
      "channelCode TEXT,"
      "isOnline TEXT,"
      "cameraType TEXT,"
      "operation TEXT,"
      "customOperation TEXT,"
      "P1 TEXT,"
      "P3 TEXT,"
      "P4 TEXT"
      ");";

  res = PQexec(s_conn, create_table);
  if (res == NULL || PQresultStatus(res) != PGRES_COMMAND_OK) {
    fprintf(stderr, "CREATE TABLE failed: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    PQfinish(s_conn);
    s_conn = NULL;
    pg_mutex_unlock();
    return -1;
  }
  PQclear(res);

  static const char *indexes[] = {
      "CREATE INDEX IF NOT EXISTS idx_nodes_online ON nodes(isOnline)",
      "CREATE INDEX IF NOT EXISTS idx_nodes_camera ON nodes(cameraType)",
      "CREATE INDEX IF NOT EXISTS idx_nodes_operation ON nodes(operation)",
      "CREATE INDEX IF NOT EXISTS idx_nodes_p1 ON nodes(P1)",
      "CREATE INDEX IF NOT EXISTS idx_nodes_p3 ON nodes(P3)",
      "CREATE INDEX IF NOT EXISTS idx_nodes_p4 ON nodes(P4)",
      "CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name)",
  };
  for (size_t i = 0; i < sizeof(indexes) / sizeof(indexes[0]); i++) {
    res = PQexec(s_conn, indexes[i]);
    if (res == NULL || PQresultStatus(res) != PGRES_COMMAND_OK) {
      fprintf(stderr, "CREATE INDEX failed: %s (%s)\n",
              PQerrorMessage(s_conn), indexes[i]);
      PQclear(res);
      PQfinish(s_conn);
      s_conn = NULL;
      pg_mutex_unlock();
      return -1;
    }
    PQclear(res);
  }

  pg_mutex_unlock();
  return 0;
}

static void pg_cleanup(void) {
  pg_mutex_lock();
  if (s_conn != NULL) {
    PQfinish(s_conn);
    s_conn = NULL;
  }
  pg_mutex_unlock();
}

static int pg_is_available(void) {
  pg_mutex_lock();
  int result = 0;
  if (s_conn == NULL) {
    pg_mutex_unlock();
    return 0;
  }

  PGresult *res = PQexec(s_conn, "SELECT COUNT(*) FROM nodes");
  if (res == NULL || PQresultStatus(res) != PGRES_TUPLES_OK ||
      PQntuples(res) < 1) {
    PQclear(res);
    pg_mutex_unlock();
    return 0;
  }

  int count = atoi(PQgetvalue(res, 0, 0));
  PQclear(res);
  result = count > 0;
  pg_mutex_unlock();
  return result;
}

static int pg_get_nodes(struct ds_query *query, struct ds_result *result) {
  if (s_conn == NULL || query == NULL || result == NULL) return -1;
  pg_mutex_lock();

  char where[MAX_WHERE_LEN] = "";
  struct param_list params;
  plist_init(&params);

  build_where_sql(query, where, MAX_WHERE_LEN, &params);

  char sql[MAX_SQL_LEN];
  PGresult *res;
  int rc_ok;

  if (where[0] == '\0') {
    snprintf(sql, sizeof(sql), "SELECT COUNT(*) FROM nodes");
  } else {
    snprintf(sql, sizeof(sql), "SELECT COUNT(*) FROM nodes WHERE %s", where);
  }

  res = pg_exec_params_locked(sql, &params);
  rc_ok = (res != NULL && PQresultStatus(res) == PGRES_TUPLES_OK &&
           PQntuples(res) >= 1);
  if (!rc_ok) {
    fprintf(stderr, "PG count error: %s (sql: %s)\n",
            s_conn != NULL ? PQerrorMessage(s_conn) : "no connection", sql);
    PQclear(res);
    plist_free(&params);
    pg_mutex_unlock();
    return -1;
  }
  result->total = atoi(PQgetvalue(res, 0, 0));
  PQclear(res);

  int offset = (query->page - 1) * query->pageSize;

  if (where[0] == '\0') {
    snprintf(sql, sizeof(sql),
             "SELECT id, name, channelCode, isOnline, cameraType, operation,"
             " customOperation, P1, P3, P4 FROM nodes"
             " ORDER BY id LIMIT $%d OFFSET $%d",
             params.count + 1, params.count + 2);
  } else {
    snprintf(sql, sizeof(sql),
             "SELECT id, name, channelCode, isOnline, cameraType, operation,"
             " customOperation, P1, P3, P4 FROM nodes WHERE %s"
             " ORDER BY id LIMIT $%d OFFSET $%d",
             where, params.count + 1, params.count + 2);
  }

  // 分页整数以文本格式绑定（libpq text 协议无整型直传）
  char limit_buf[16], offset_buf[16];
  snprintf(limit_buf, sizeof(limit_buf), "%d", query->pageSize);
  snprintf(offset_buf, sizeof(offset_buf), "%d", offset);
  plist_add_text(&params, limit_buf);
  plist_add_text(&params, offset_buf);

  res = pg_exec_params_locked(sql, &params);
  rc_ok = (res != NULL && PQresultStatus(res) == PGRES_TUPLES_OK);
  if (!rc_ok) {
    fprintf(stderr, "PG select error: %s (sql: %s)\n",
            s_conn != NULL ? PQerrorMessage(s_conn) : "no connection", sql);
    PQclear(res);
    plist_free(&params);
    pg_mutex_unlock();
    return -1;
  }

  int ntuples = PQntuples(res);
  if (ntuples > query->pageSize) ntuples = query->pageSize;

  result->nodes = (struct ds_node *) malloc(sizeof(struct ds_node) * (size_t) query->pageSize);
  if (result->nodes == NULL) {
    PQclear(res);
    plist_free(&params);
    pg_mutex_unlock();
    return -1;
  }

  result->count = 0;
  for (int row = 0; row < ntuples && result->count < query->pageSize; row++) {
    struct ds_node *node = &result->nodes[result->count];
    // 按显式列清单的索引读取（0-9），与 SELECT 列顺序一一对应
    const char *id = PQgetvalue(res, row, 0);
    const char *name = PQgetvalue(res, row, 1);
    const char *channelCode = PQgetvalue(res, row, 2);
    const char *isOnline = PQgetvalue(res, row, 3);
    const char *cameraType = PQgetvalue(res, row, 4);
    const char *operation = PQgetvalue(res, row, 5);
    const char *customOperation = PQgetvalue(res, row, 6);
    const char *p1 = PQgetvalue(res, row, 7);
    const char *p3 = PQgetvalue(res, row, 8);
    const char *p4 = PQgetvalue(res, row, 9);

    // libpq 对 NULL 值返回空串，与 sqlite 路径 NULL→"" 兜底语义一致
    snprintf(node->id, sizeof(node->id), "%s", id ? id : "");
    snprintf(node->name, sizeof(node->name), "%s", name ? name : "");
    snprintf(node->channelCode, sizeof(node->channelCode), "%s", channelCode ? channelCode : "");
    snprintf(node->isOnline, sizeof(node->isOnline), "%s", isOnline ? isOnline : "");
    snprintf(node->cameraType, sizeof(node->cameraType), "%s", cameraType ? cameraType : "");
    snprintf(node->operation, sizeof(node->operation), "%s", operation ? operation : "");
    snprintf(node->customOperation, sizeof(node->customOperation), "%s", customOperation ? customOperation : "");
    snprintf(node->P1, sizeof(node->P1), "%s", p1 ? p1 : "");
    snprintf(node->P3, sizeof(node->P3), "%s", p3 ? p3 : "");
    snprintf(node->P4, sizeof(node->P4), "%s", p4 ? p4 : "");

    // 读取路径不使用这些标志位，初始化为 0 防止垃圾值
    node->has_operation = 0;
    node->has_customOperation = 0;

    result->count++;
  }

  PQclear(res);
  plist_free(&params);
  pg_mutex_unlock();
  return 0;
}

static int pg_update_nodes(struct ds_node *nodes, int count) {
  if (s_conn == NULL || nodes == NULL || count <= 0) return -1;
  pg_mutex_lock();

  PGresult *res = PQexec(s_conn, "BEGIN");
  if (res == NULL || PQresultStatus(res) != PGRES_COMMAND_OK) {
    fprintf(stderr, "BEGIN failed: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    pg_mutex_unlock();
    return -1;
  }
  PQclear(res);

  // 按字段组合选择 3 种语句（只更新实际提供的字段，避免覆盖未提供的字段）
  static const char *SQL_BOTH =
      "UPDATE nodes SET operation = $1, customOperation = $2 WHERE id = $3";
  static const char *SQL_OP   =
      "UPDATE nodes SET operation = $1 WHERE id = $2";
  static const char *SQL_COP  =
      "UPDATE nodes SET customOperation = $1 WHERE id = $2";

  for (int i = 0; i < count; i++) {
    struct ds_node *node = &nodes[i];
    int has_op  = node->has_operation;
    int has_cop = node->has_customOperation;

    // 两个字段都未提供，跳过该更新
    if (!has_op && !has_cop) continue;

    const char *vals[3];
    int nparams;
    const char *sql;

    if (has_op && has_cop) {
      vals[0] = node->operation;
      vals[1] = node->customOperation;
      vals[2] = node->id;
      nparams = 3;
      sql = SQL_BOTH;
    } else if (has_op) {
      vals[0] = node->operation;
      vals[1] = node->id;
      nparams = 2;
      sql = SQL_OP;
    } else {  // has_cop only
      vals[0] = node->customOperation;
      vals[1] = node->id;
      nparams = 2;
      sql = SQL_COP;
    }

    res = PQexecParams(s_conn, sql, nparams, NULL, vals, NULL, NULL, 0);
    if (res == NULL || PQresultStatus(res) != PGRES_COMMAND_OK) {
      fprintf(stderr, "PG update error: %s\n", PQerrorMessage(s_conn));
      PQclear(res);
      goto fail;
    }
    PQclear(res);
  }

  // 检查 COMMIT 返回值，失败时回滚以防止事务泄漏
  res = PQexec(s_conn, "COMMIT");
  if (res == NULL || PQresultStatus(res) != PGRES_COMMAND_OK) {
    fprintf(stderr, "COMMIT failed: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    PQexec(s_conn, "ROLLBACK");
    pg_mutex_unlock();
    return -1;
  }
  PQclear(res);
  pg_mutex_unlock();
  return 0;

fail:
  PQexec(s_conn, "ROLLBACK");
  pg_mutex_unlock();
  return -1;
}

// ---- 告警事件流水增量查询（wind_alarm，告警 WS 推送专用） ----
// 表由 wind_alarm.py 建表并写入，本模块只读。
static int s_alarm_table_ok = -1;  // -1 未探测 / 0 表不存在 / 1 表存在

// 告警事件范围开关：1=同时取 ALARM 和 RECOVER，0=仅取 ALARM。
// 由 data_config.json 的 event_type 字段控制（默认 1，保持向后兼容）。
static int s_alarm_include_recover = 1;

void pg_set_alarm_include_recover(int include_recover) {
  s_alarm_include_recover = include_recover ? 1 : 0;
}

int pg_alarm_supported(void) {
  pg_mutex_lock();
  if (s_conn == NULL) {
    pg_mutex_unlock();
    return 0;
  }
  if (s_alarm_table_ok < 0) {
    // 一次性探测表是否存在（wind_alarm.py 未启动时表尚未建）
    PGresult *res =
        PQexec(s_conn, "SELECT 1 FROM to_regclass('public.wind_alarm')");
    s_alarm_table_ok =
        (res != NULL && PQresultStatus(res) == PGRES_TUPLES_OK &&
         PQntuples(res) == 1);
    PQclear(res);
    if (!s_alarm_table_ok) {
      fprintf(stderr, "wind_alarm table not found - alarm push disabled\n");
    }
  }
  int ok = s_alarm_table_ok;
  pg_mutex_unlock();
  return ok;
}

static void alarm_set_str(char *dst, size_t cap, PGresult *res, int row,
                          int col) {
  // libpq 对 NULL 返回空串，与 get_nodes 的 NULL->"" 兜底语义一致
  snprintf(dst, cap, "%s", PQgetvalue(res, row, col));
  // UTF-8 安全截断：snprintf 按字节截断，可能切断多字节字符产生非法 UTF-8，
  // 导致严格 WS 客户端拒绝整帧。截断发生时回退到最近的完整字符边界。
  size_t len = strlen(dst);
  if (len == cap - 1 && len > 0) {
    size_t i = len;
    while (i > 0 && ((unsigned char) dst[i - 1] & 0xC0) == 0x80) i--;
    if (i > 0) {
      unsigned char lead = (unsigned char) dst[i - 1];
      int need = lead < 0x80 ? 1 : lead < 0xE0 ? 2 : lead < 0xF0 ? 3 : 4;
      if ((int) (len - (i - 1)) != need) dst[i - 1] = '\0';  // 序列不完整，砍掉首字节
    }
  }
}

// 数值列：SQL NULL 用 NAN 表示，JSON 序列化时输出 null（前端显示 '-'），
// 与真实 0 区分；库里的 NaN/Infinity 同样会在序列化阶段变成 null。
static double alarm_get_num(PGresult *res, int row, int col) {
  if (PQgetisnull(res, row, col)) return NAN;
  return atof(PQgetvalue(res, row, col));
}

// 单行结果填充（三处告警查询共用）
static void alarm_fill_row(struct ds_alarm *r, PGresult *res, int i) {
  memset(r, 0, sizeof(*r));
  r->id = strtoull(PQgetvalue(res, i, 0), NULL, 10);
  alarm_set_str(r->event, sizeof(r->event), res, i, 1);
  alarm_set_str(r->ts, sizeof(r->ts), res, i, 2);
  alarm_set_str(r->region_company_name, sizeof(r->region_company_name), res, i, 3);
  alarm_set_str(r->station_name, sizeof(r->station_name), res, i, 4);
  alarm_set_str(r->device_id, sizeof(r->device_id), res, i, 5);
  alarm_set_str(r->device_name, sizeof(r->device_name), res, i, 6);
  alarm_set_str(r->point_code, sizeof(r->point_code), res, i, 7);
  alarm_set_str(r->point_name, sizeof(r->point_name), res, i, 8);
  alarm_set_str(r->rule_code, sizeof(r->rule_code), res, i, 9);
  alarm_set_str(r->alarm_type, sizeof(r->alarm_type), res, i, 10);
  r->temperature = alarm_get_num(res, i, 11);
  r->temp_rate = 0;    // wind_alarm 表无此列，前端暂不展示温升速率
  r->range_1h = alarm_get_num(res, i, 12);
  r->range_20s = alarm_get_num(res, i, 13);
  r->alarm_value = alarm_get_num(res, i, 14);
  // detail 字段已从前端展示与接口输出中移除，不再查询填充
}

// 拉取 id > after_id 的新告警事件（按 id 升序，最多 max_rows 行）。
// 返回实际行数；连接不可用或查询失败返回 -1。
int pg_get_new_alarms(unsigned long long after_id, struct ds_alarm *rows,
                      int max_rows) {
  if (s_conn == NULL || rows == NULL || max_rows <= 0) return -1;
  pg_mutex_lock();
  if (s_conn == NULL) {
    pg_mutex_unlock();
    return -1;
  }

  // 主键范围扫描，单轮上限由调用方控制（100 行），避免一次拉爆
  char idbuf[32], limbuf[16];
  snprintf(idbuf, sizeof(idbuf), "%llu", after_id);
  snprintf(limbuf, sizeof(limbuf), "%d", max_rows);
  const char *vals[2] = {idbuf, limbuf};

  static const char *SQL_ALL =
      "SELECT id, event,"
      " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
      " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
      " device_id, COALESCE(device_name, ''),"
      " point_code, COALESCE(point_name, ''),"
      " rule_code, COALESCE(alarm_type, ''),"
      " temperature,"
      " range_1h, range_20s,"
      " alarm_value"
      " FROM wind_alarm WHERE id > $1 ORDER BY id ASC LIMIT $2";

  static const char *SQL_ALARM_ONLY =
      "SELECT id, event,"
      " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
      " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
      " device_id, COALESCE(device_name, ''),"
      " point_code, COALESCE(point_name, ''),"
      " rule_code, COALESCE(alarm_type, ''),"
      " temperature,"
      " range_1h, range_20s,"
      " alarm_value"
      " FROM wind_alarm WHERE id > $1 AND event = 'ALARM'"
      " ORDER BY id ASC LIMIT $2";

  const char *sql = s_alarm_include_recover ? SQL_ALL : SQL_ALARM_ONLY;

  PGresult *res = PQexecParams(s_conn, sql, 2, NULL, vals, NULL, NULL, 0);
  if (res == NULL || PQresultStatus(res) != PGRES_TUPLES_OK) {
    fprintf(stderr, "PG alarm query error: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    pg_mutex_unlock();
    return -1;
  }

  int n = PQntuples(res);
  if (n > max_rows) n = max_rows;
  for (int i = 0; i < n; i++) alarm_fill_row(&rows[i], res, i);
  PQclear(res);
  pg_mutex_unlock();
  return n;
}

// 按 id 倒序分页查询告警历史（最新在前），供 /api/alarms/get 使用。
// point_code / rule_code / event / alarm_type 为可选过滤（NULL 或空串 = 不过滤），
// alarm_type 支持逗号分隔多值（如 "01-绝对值报警,02-死值校验"）。
// 值全部走 PQexecParams 参数化，列名硬编码，无注入面。
// total_out 返回过滤后匹配总数（前端分页器用）；返回行数，空页 0，失败 -1。
int pg_get_alarms_page(int page, int page_size, unsigned long long *total_out,
                       struct ds_alarm *rows, int max_rows,
                       const char *point_code, const char *rule_code,
                       const char *event, const char *alarm_type,
                       const char *keyword, const char *date) {
  if (total_out != NULL) *total_out = 0;
  if (s_conn == NULL || rows == NULL || max_rows <= 0 ||
      page < 1 || page_size < 1) {
    return -1;
  }
  if (page_size > max_rows) page_size = max_rows;

  const int use_point = (point_code != NULL && point_code[0] != '\0');
  const int use_rule = (rule_code != NULL && rule_code[0] != '\0');
  const int alarm_only = !s_alarm_include_recover;
  // event 过滤始终生效；alarm_only 时额外强制 event='ALARM'，
  // 用户若选 RECOVER 则 WHERE event='ALARM' AND event='RECOVER' 返回空。
  const int use_event = (event != NULL && event[0] != '\0');
  // 告警类型多值过滤：逗号分隔，最多 3 类（01/02/03）。值为固定中文标签，
  // 走参数化传递，无注入面。
  char types[3][64];
  int ntypes = 0;
  if (alarm_type != NULL && alarm_type[0] != '\0') {
    const char *p = alarm_type;
    while (*p != '\0' && ntypes < 3) {
      const char *comma = strchr(p, ',');
      size_t len = comma != NULL ? (size_t) (comma - p) : strlen(p);
      if (len > 0 && len < sizeof(types[0])) {
        memcpy(types[ntypes], p, len);
        types[ntypes][len] = '\0';
        ntypes++;
      }
      if (comma == NULL) break;
      p = comma + 1;
    }
  }
  // 关键字模糊搜索：场站/设备名称/设备ID 任一匹配（与视频设备 keyword 语义一致）。
  // 走参数化 LIKE，keyword 中的 %/_ 视为通配符，属预期行为。
  const int use_keyword = (keyword != NULL && keyword[0] != '\0');
  char like_pattern[256] = "";
  if (use_keyword) snprintf(like_pattern, sizeof(like_pattern), "%%%s%%", keyword);
  // 单日过滤：date 为 'YYYY-MM-DD'（net.c 已做严格校验）。用半开区间
  // [date 00:00, date+1 00:00) 覆盖整天，避免 23:59:59 边界漏行。
  const int use_date = (date != NULL && date[0] != '\0');
  // point_code 支持逗号分隔多值（前端「绕组温度」组 = 6 个测点编码一起过滤），
  // 单值保持 point_code = $n，多值用 (point_code = $n OR ...)。全部参数化。
  char points[8][40];
  int npoints = 0;
  if (use_point) {
    const char *p = point_code;
    while (*p != '\0' && npoints < 8) {
      const char *comma = strchr(p, ',');
      size_t len = comma != NULL ? (size_t) (comma - p) : strlen(p);
      if (len > 0 && len < sizeof(points[0])) {
        memcpy(points[npoints], p, len);
        points[npoints][len] = '\0';
        npoints++;
      }
      if (comma == NULL) break;
      p = comma + 1;
    }
  }

  pg_mutex_lock();
  if (s_conn == NULL) {
    pg_mutex_unlock();
    return -1;
  }

  // 先取总数（带相同过滤条件）：wind_alarm 为只追加的告警流水表，
  // 规模远小于秒级明细表。过滤列参数编号从 $1 起。
  char count_sql[896];
  const char *cvals[20];
  int cn = 0;
  strcpy(count_sql, "SELECT count(*) FROM wind_alarm");
  char cwhere[640] = "";
  int cidx = 1;
  int has_where = 0;
  if (alarm_only) {
    strcpy(cwhere, " WHERE event = 'ALARM'");
    has_where = 1;
  }
  if (npoints == 1) {
    const char *conj = has_where ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s point_code = $%d", conj, cidx);
    cidx++;
    cvals[cn++] = points[0];
    has_where = 1;
  } else if (npoints > 1) {
    char pcond[256];
    int plen = snprintf(pcond, sizeof(pcond), "(point_code = $%d", cidx);
    cvals[cn++] = points[0];
    cidx++;
    for (int t = 1; t < npoints; t++) {
      plen += snprintf(pcond + plen, sizeof(pcond) - plen,
                       " OR point_code = $%d", cidx);
      cvals[cn++] = points[t];
      cidx++;
    }
    snprintf(pcond + plen, sizeof(pcond) - plen, ")");
    const char *conj = has_where ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s %s", conj, pcond);
    has_where = 1;
  }
  if (use_rule) {
    const char *conj = has_where ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s rule_code = $%d", conj, cidx);
    cidx++;
    cvals[cn++] = rule_code;
    has_where = 1;
  }
  if (use_event) {
    const char *conj = has_where ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s event = $%d", conj, cidx);
    cidx++;
    cvals[cn++] = event;
    has_where = 1;
  }
  if (ntypes > 0) {
    char atype[256];
    int alen = snprintf(atype, sizeof(atype), "(alarm_type = $%d", cidx);
    cvals[cn++] = types[0];
    cidx++;
    for (int t = 1; t < ntypes; t++) {
      alen += snprintf(atype + alen, sizeof(atype) - alen,
                       " OR alarm_type = $%d", cidx);
      cvals[cn++] = types[t];
      cidx++;
    }
    snprintf(atype + alen, sizeof(atype) - alen, ")");
    const char *conj = has_where ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s %s", conj, atype);
    has_where = 1;
  }
  if (use_keyword) {
    const char *conj = has_where ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s (station_name LIKE $%d OR device_name LIKE $%d"
             " OR device_id LIKE $%d)", conj, cidx, cidx + 1, cidx + 2);
    cidx += 3;
    cvals[cn++] = like_pattern;
    cvals[cn++] = like_pattern;
    cvals[cn++] = like_pattern;
    has_where = 1;
  }
  if (use_date) {
    const char *conj = has_where ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s ts >= $%d::date AND ts < ($%d::date + 1)", conj, cidx, cidx);
    cidx++;
    cvals[cn++] = date;
    has_where = 1;
  }
  strcat(count_sql, cwhere);
  PGresult *cres = PQexecParams(s_conn, count_sql, cn, NULL,
                                cn > 0 ? cvals : NULL, NULL, NULL, 0);
  if (cres == NULL || PQresultStatus(cres) != PGRES_TUPLES_OK ||
      PQntuples(cres) != 1) {
    fprintf(stderr, "PG alarm count error: %s\n", PQerrorMessage(s_conn));
    PQclear(cres);
    pg_mutex_unlock();
    return -1;
  }
  unsigned long long total = strtoull(PQgetvalue(cres, 0, 0), NULL, 10);
  PQclear(cres);
  if (total_out != NULL) *total_out = total;

  long long offset = (long long) (page - 1) * (long long) page_size;
  if (offset < 0 || offset >= (long long) total) {
    pg_mutex_unlock();
    return 0;  // 超出末页：合法空结果
  }

  char limitbuf[16], offsetbuf[32];
  snprintf(limitbuf, sizeof(limitbuf), "%d", page_size);
  snprintf(offsetbuf, sizeof(offsetbuf), "%lld", offset);
  const char *vals[22] = {limitbuf, offsetbuf, NULL, NULL, NULL, NULL,
                          NULL, NULL, NULL, NULL, NULL, NULL,
                          NULL, NULL, NULL, NULL, NULL, NULL,
                          NULL, NULL, NULL, NULL};
  int vn = 2;

  // 分页查询：$1=LIMIT $2=OFFSET，过滤列从 $3 起
  static const char *SELECT_COLS =
      "SELECT id, event,"
      " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
      " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
      " device_id, COALESCE(device_name, ''),"
      " point_code, COALESCE(point_name, ''),"
      " rule_code, COALESCE(alarm_type, ''),"
      " temperature,"
      " range_1h, range_20s,"
      " alarm_value"
      " FROM wind_alarm";
  char sql[1400];
  strcpy(sql, SELECT_COLS);
  char where[640] = "";
  int widx = 3;
  int whas = 0;
  if (alarm_only) {
    strcpy(where, " WHERE event = 'ALARM'");
    whas = 1;
  }
  if (npoints == 1) {
    const char *conj = whas ? " AND" : " WHERE";
    snprintf(where + strlen(where), sizeof(where) - strlen(where),
             "%s point_code = $%d", conj, widx);
    widx++;
    vals[vn++] = points[0];
    whas = 1;
  } else if (npoints > 1) {
    char pcond[256];
    int plen = snprintf(pcond, sizeof(pcond), "(point_code = $%d", widx);
    vals[vn++] = points[0];
    widx++;
    for (int t = 1; t < npoints; t++) {
      plen += snprintf(pcond + plen, sizeof(pcond) - plen,
                       " OR point_code = $%d", widx);
      vals[vn++] = points[t];
      widx++;
    }
    snprintf(pcond + plen, sizeof(pcond) - plen, ")");
    const char *conj = whas ? " AND" : " WHERE";
    snprintf(where + strlen(where), sizeof(where) - strlen(where),
             "%s %s", conj, pcond);
    whas = 1;
  }
  if (use_rule) {
    const char *conj = whas ? " AND" : " WHERE";
    snprintf(where + strlen(where), sizeof(where) - strlen(where),
             "%s rule_code = $%d", conj, widx);
    widx++;
    vals[vn++] = rule_code;
    whas = 1;
  }
  if (use_event) {
    const char *conj = whas ? " AND" : " WHERE";
    snprintf(where + strlen(where), sizeof(where) - strlen(where),
             "%s event = $%d", conj, widx);
    widx++;
    vals[vn++] = event;
    whas = 1;
  }
  if (ntypes > 0) {
    char atype[256];
    int alen = snprintf(atype, sizeof(atype), "(alarm_type = $%d", widx);
    vals[vn++] = types[0];
    widx++;
    for (int t = 1; t < ntypes; t++) {
      alen += snprintf(atype + alen, sizeof(atype) - alen,
                       " OR alarm_type = $%d", widx);
      vals[vn++] = types[t];
      widx++;
    }
    snprintf(atype + alen, sizeof(atype) - alen, ")");
    const char *conj = whas ? " AND" : " WHERE";
    snprintf(where + strlen(where), sizeof(where) - strlen(where),
             "%s %s", conj, atype);
    whas = 1;
  }
  if (use_keyword) {
    const char *conj = whas ? " AND" : " WHERE";
    snprintf(where + strlen(where), sizeof(where) - strlen(where),
             "%s (station_name LIKE $%d OR device_name LIKE $%d"
             " OR device_id LIKE $%d)", conj, widx, widx + 1, widx + 2);
    widx += 3;
    vals[vn++] = like_pattern;
    vals[vn++] = like_pattern;
    vals[vn++] = like_pattern;
    whas = 1;
  }
  if (use_date) {
    const char *conj = whas ? " AND" : " WHERE";
    snprintf(where + strlen(where), sizeof(where) - strlen(where),
             "%s ts >= $%d::date AND ts < ($%d::date + 1)", conj, widx, widx);
    widx++;
    vals[vn++] = date;
    whas = 1;
  }
  strcat(sql, where);
  strcat(sql, " ORDER BY id DESC LIMIT $1 OFFSET $2");

  PGresult *res = PQexecParams(s_conn, sql, vn, NULL, vals, NULL, NULL, 0);
  if (res == NULL || PQresultStatus(res) != PGRES_TUPLES_OK) {
    fprintf(stderr, "PG alarm page query error: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    pg_mutex_unlock();
    return -1;
  }

  int n = PQntuples(res);
  if (n > page_size) n = page_size;
  for (int i = 0; i < n; i++) alarm_fill_row(&rows[i], res, i);
  PQclear(res);
  pg_mutex_unlock();
  return n;
}

// 按时间区间导出告警：ts 落在 [start, end]（闭区间），按 id 升序返回
// （导出文件按时间从早到晚排列）。最多 max_rows 行。
// start/end 为归一化的 'YYYY-MM-DD HH:MM:SS'，合法性由调用方校验。
int pg_get_alarms_range(const char *start, const char *end,
                        struct ds_alarm *rows, int max_rows) {
  if (s_conn == NULL || rows == NULL || max_rows <= 0 ||
      start == NULL || start[0] == '\0' || end == NULL || end[0] == '\0') {
    return -1;
  }
  pg_mutex_lock();
  if (s_conn == NULL) {
    pg_mutex_unlock();
    return -1;
  }

  char limbuf[16];
  snprintf(limbuf, sizeof(limbuf), "%d", max_rows);
  const char *vals[3] = {start, end, limbuf};

  // 闭区间实现：ts < end + 1s（秒级粒度），与 Python 导出脚本语义一致
  static const char *SQL_ALL =
      "SELECT id, event,"
      " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
      " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
      " device_id, COALESCE(device_name, ''),"
      " point_code, COALESCE(point_name, ''),"
      " rule_code, COALESCE(alarm_type, ''),"
      " temperature,"
      " range_1h, range_20s,"
      " alarm_value"
      " FROM wind_alarm"
      " WHERE ts >= $1::timestamp"
      " AND ts < ($2::timestamp + interval '1 second')"
      " ORDER BY ts ASC, id ASC LIMIT $3";

  static const char *SQL_ALARM_ONLY =
      "SELECT id, event,"
      " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
      " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
      " device_id, COALESCE(device_name, ''),"
      " point_code, COALESCE(point_name, ''),"
      " rule_code, COALESCE(alarm_type, ''),"
      " temperature,"
      " range_1h, range_20s,"
      " alarm_value"
      " FROM wind_alarm"
      " WHERE ts >= $1::timestamp"
      " AND ts < ($2::timestamp + interval '1 second')"
      " AND event = 'ALARM'"
      " ORDER BY ts ASC, id ASC LIMIT $3";

  // CSV 导出固定只取 ALARM（不受 event_type 开关影响）
  const char *sql = SQL_ALARM_ONLY;

  PGresult *res = PQexecParams(s_conn, sql, 3, NULL, vals, NULL, NULL, 0);
  if (res == NULL || PQresultStatus(res) != PGRES_TUPLES_OK) {
    fprintf(stderr, "PG alarm export query error: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    pg_mutex_unlock();
    return -1;
  }

  int n = PQntuples(res);
  if (n > max_rows) n = max_rows;
  for (int i = 0; i < n; i++) alarm_fill_row(&rows[i], res, i);
  PQclear(res);
  pg_mutex_unlock();
  return n;
}

// 启动预热：拉取最近 max_rows 行（旧 -> 新返回），用于初始化快照缓存与增量
// 游标，避免服务重启后把历史告警当作新增事件重放给客户端。
int pg_get_recent_alarms(struct ds_alarm *rows, int max_rows) {
  if (s_conn == NULL || rows == NULL || max_rows <= 0) return -1;
  pg_mutex_lock();
  if (s_conn == NULL) {
    pg_mutex_unlock();
    return -1;
  }

  char limbuf[16];
  snprintf(limbuf, sizeof(limbuf), "%d", max_rows);
  const char *vals[1] = {limbuf};

  static const char *SQL_ALL =
      "SELECT id, event,"
      " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
      " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
      " device_id, COALESCE(device_name, ''),"
      " point_code, COALESCE(point_name, ''),"
      " rule_code, COALESCE(alarm_type, ''),"
      " temperature,"
      " range_1h, range_20s,"
      " alarm_value"
      " FROM wind_alarm ORDER BY id DESC LIMIT $1";

  static const char *SQL_ALARM_ONLY =
      "SELECT id, event,"
      " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
      " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
      " device_id, COALESCE(device_name, ''),"
      " point_code, COALESCE(point_name, ''),"
      " rule_code, COALESCE(alarm_type, ''),"
      " temperature,"
      " range_1h, range_20s,"
      " alarm_value"
      " FROM wind_alarm WHERE event = 'ALARM' ORDER BY id DESC LIMIT $1";

  const char *sql = s_alarm_include_recover ? SQL_ALL : SQL_ALARM_ONLY;

  PGresult *res = PQexecParams(s_conn, sql, 1, NULL, vals, NULL, NULL, 0);
  if (res == NULL || PQresultStatus(res) != PGRES_TUPLES_OK) {
    fprintf(stderr, "PG alarm recent query error: %s\n", PQerrorMessage(s_conn));
    PQclear(res);
    pg_mutex_unlock();
    return -1;
  }

  int n = PQntuples(res);
  if (n > max_rows) n = max_rows;
  // DESC 取回，倒序填入调用方数组（旧 -> 新）
  for (int i = 0; i < n; i++) alarm_fill_row(&rows[i], res, n - 1 - i);
  PQclear(res);
  pg_mutex_unlock();
  return n;
}

// ---- 光伏电流异常分页查询（pv_circuit_ab） ----
// 按 abnormal_date DESC, ts DESC 排序；可选单日过滤（abnormal_date）、三个精确过滤
// （region_company_name / station_name / device_id）、keyword 模糊搜索（场站/逆变器名/ID）。
// 参数化 SQL，列名硬编码。
int pg_get_pv_circuit_ab_page(int page, int page_size,
                              unsigned long long *total_out,
                              struct ds_pv_circuit_ab *rows, int max_rows,
                              const char *date,
                              const char *region,
                              const char *station_name,
                              const char *device_id,
                              const char *keyword) {
  if (total_out != NULL) *total_out = 0;
  if (s_conn == NULL || rows == NULL || max_rows <= 0 ||
      page < 1 || page_size < 1) return -1;
  if (page_size > max_rows) page_size = max_rows;

  const int use_date       = (date != NULL && date[0] != '\0');
  const int use_region     = (region != NULL && region[0] != '\0');
  const int use_station    = (station_name != NULL && station_name[0] != '\0');
  const int use_device     = (device_id != NULL && device_id[0] != '\0');
  const int use_keyword    = (keyword != NULL && keyword[0] != '\0');
  char like_pattern[256] = "";
  if (use_keyword) snprintf(like_pattern, sizeof(like_pattern), "%%%s%%", keyword);

  pg_mutex_lock();
  if (s_conn == NULL) { pg_mutex_unlock(); return -1; }

  // --- WHERE 片段：COUNT 和 SELECT 共用 ---
  char cwhere[512] = "";
  const char *cvals[20];
  int cn = 0, cidx = 1, chas = 0;
  if (use_date) {
    const char *conj = chas ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s abnormal_date = $%d", conj, cidx);
    cvals[cn++] = date; cidx++; chas = 1;
  }
  if (use_region) {
    const char *conj = chas ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s region_company_name = $%d", conj, cidx);
    cvals[cn++] = region; cidx++; chas = 1;
  }
  if (use_station) {
    const char *conj = chas ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s station_name = $%d", conj, cidx);
    cvals[cn++] = station_name; cidx++; chas = 1;
  }
  if (use_device) {
    const char *conj = chas ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s device_id = $%d", conj, cidx);
    cvals[cn++] = device_id; cidx++; chas = 1;
  }
  if (use_keyword) {
    const char *conj = chas ? " AND" : " WHERE";
    snprintf(cwhere + strlen(cwhere), sizeof(cwhere) - strlen(cwhere),
             "%s (station_name LIKE $%d OR inverter_name LIKE $%d OR device_id LIKE $%d)",
             conj, cidx, cidx + 1, cidx + 2);
    cvals[cn++] = like_pattern; cvals[cn++] = like_pattern; cvals[cn++] = like_pattern;
    cidx += 3; chas = 1;
  }

  // --- COUNT ---
  char count_sql[512];
  snprintf(count_sql, sizeof(count_sql), "SELECT count(*) FROM pv_circuit_ab%s", cwhere);
  PGresult *res = PQexecParams(s_conn, count_sql, cn, NULL, cvals, NULL, NULL, 0);
  if (res == NULL || PQresultStatus(res) != PGRES_TUPLES_OK) {
    fprintf(stderr, "PG pv_circuit_ab count error: %s\n", PQerrorMessage(s_conn));
    PQclear(res); pg_mutex_unlock(); return -1;
  }
  if (total_out) {
    char *v = PQgetvalue(res, 0, 0);
    *total_out = v ? strtoull(v, NULL, 10) : 0;
  }
  PQclear(res);

  // --- SELECT ---
  char limbuf[16], offbuf[16];
  snprintf(limbuf, sizeof(limbuf), "%d", page_size);
  snprintf(offbuf, sizeof(offbuf), "%d", (page - 1) * page_size);

  char sel_sql[1280];
  snprintf(sel_sql, sizeof(sel_sql),
    "SELECT COALESCE(to_char(abnormal_date, 'YYYY-MM-DD'), ''),"
    " COALESCE(region_company_name, ''), COALESCE(station_name, ''),"
    " COALESCE(site_id, ''), device_id, COALESCE(inverter_name, ''),"
    " COALESCE(to_char(ts, 'YYYY-MM-DD HH24:MI:SS'), ''),"
    " COALESCE(time_window, ''),"
    " total_branch_cnt, neg_branch_cnt, zero_branch_cnt, fluct_branch_cnt,"
    " total_neg_seconds, total_zero_seconds"
    " FROM pv_circuit_ab%s"
    " ORDER BY abnormal_date DESC, ts DESC, device_id ASC LIMIT $%d OFFSET $%d",
    cwhere, cn + 1, cn + 2);

  const char *svals[22];
  int sn = 0;
  for (int i = 0; i < cn; i++) svals[sn++] = cvals[i];
  svals[sn++] = limbuf;
  svals[sn++] = offbuf;

  res = PQexecParams(s_conn, sel_sql, sn, NULL, svals, NULL, NULL, 0);
  if (res == NULL || PQresultStatus(res) != PGRES_TUPLES_OK) {
    fprintf(stderr, "PG pv_circuit_ab query error: %s\n", PQerrorMessage(s_conn));
    PQclear(res); pg_mutex_unlock(); return -1;
  }

  int n = PQntuples(res);
  if (n > page_size) n = page_size;
  for (int i = 0; i < n; i++) {
    struct ds_pv_circuit_ab *r = &rows[i];
    #define S(c,d,s) do { const char* _v=PQgetvalue(res,i,d); strncpy(r->c,_v?_v:"",s-1); r->c[s-1]='\0'; } while(0)
    #define I(c,d) do { const char* _v=PQgetvalue(res,i,d); r->c=_v?atoi(_v):0; } while(0)
    S(abnormal_date,0,16);
    S(region_company_name,1,128);
    S(station_name,2,128);
    S(site_id,3,64);
    S(device_id,4,64);
    S(inverter_name,5,128);
    S(ts,6,24);
    S(time_window,7,32);
    I(total_branch_cnt,8);
    I(neg_branch_cnt,9);
    I(zero_branch_cnt,10);
    I(fluct_branch_cnt,11);
    I(total_neg_seconds,12);
    I(total_zero_seconds,13);
    #undef S
    #undef I
  }
  PQclear(res);
  pg_mutex_unlock();
  return n;
}

// 对应 data_source.h 的通用入口（SQLite/CSV 模式返回 -1）
int ds_get_pv_circuit_ab_page(int page, int page_size,
                              unsigned long long *total_out,
                              struct ds_pv_circuit_ab *rows, int max_rows,
                              const char *date,
                              const char *region,
                              const char *station_name,
                              const char *device_id,
                              const char *keyword) {
  return pg_get_pv_circuit_ab_page(page, page_size, total_out, rows, max_rows,
                                   date, region, station_name, device_id, keyword);
}

const struct ds_driver pg_driver = {
    "pg",
    pg_init,
    pg_cleanup,
    pg_is_available,
    pg_get_nodes,
    pg_update_nodes,
};
