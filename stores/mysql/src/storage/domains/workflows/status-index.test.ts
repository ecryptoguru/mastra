import { randomUUID } from 'node:crypto';
import { TABLE_WORKFLOW_SNAPSHOT } from '@mastra/core/storage';
import type { WorkflowsStorage } from '@mastra/core/storage';
import { createPool } from 'mysql2/promise';
import type { Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MySQLStore } from '../../index';
import { WorkflowsMySQL } from './index';

const ROOT_CONFIG = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_ROOT_USER || 'root',
  password: process.env.MYSQL_ROOT_PASSWORD || 'root',
  allowPublicKeyRetrieval: true,
};

const database = `workflow_status_index_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

describe('WorkflowsMySQL status index', () => {
  const workflowName = `status-index-${randomUUID()}`;
  let admin: Pool;
  let mysqlStore: MySQLStore;
  let pool: Pool;
  let workflows: WorkflowsStorage;

  beforeAll(async () => {
    admin = createPool({ ...ROOT_CONFIG, connectionLimit: 1 });
    await admin.query(`CREATE DATABASE \`${database}\``);
    mysqlStore = new MySQLStore({ ...ROOT_CONFIG, database, id: 'workflow-status-index' });
    await mysqlStore.init();
    pool = createPool({ ...ROOT_CONFIG, database, connectionLimit: 5 });
    workflows = (await mysqlStore.getStore('workflows'))!;

    // 1,000 runs of one workflow with 1% running, so the planner prefers the status index.
    const rows: unknown[][] = [];
    for (let i = 0; i < 1000; i++) {
      const status = i % 100 === 0 ? 'running' : i % 100 === 1 ? 'waiting' : 'success';
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
      rows.push([
        workflowName,
        `run-${i}`,
        null,
        JSON.stringify({ status, value: {}, context: { pad: 'x'.repeat(200) } }),
        at,
        at,
      ]);
    }
    await pool.query(
      `INSERT INTO ${TABLE_WORKFLOW_SNAPSHOT} (workflow_name, run_id, resourceId, snapshot, createdAt, updatedAt) VALUES ?`,
      [rows],
    );
    await pool.query(`ANALYZE TABLE ${TABLE_WORKFLOW_SNAPSHOT}`);
  }, 60_000);

  afterAll(async () => {
    await mysqlStore?.close().catch(() => {});
    await pool?.end().catch(() => {});
    try {
      await admin?.query(`DROP DATABASE IF EXISTS \`${database}\``);
    } finally {
      await admin?.end().catch(() => {});
    }
  });

  it('creates a functional status index during init', async () => {
    const [rows] = await pool.query<any[]>(
      `SELECT COLUMN_NAME, EXPRESSION FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX`,
      [database, TABLE_WORKFLOW_SNAPSHOT, 'mastra_workflow_snapshot_status_idx'],
    );

    expect(rows.map(row => row.COLUMN_NAME ?? row.column_name ?? null)).toEqual(['workflow_name', null, 'createdAt']);
    const expression = String(rows[1]!.EXPRESSION ?? rows[1]!.expression);
    expect(expression).toContain('$.status');
    expect(expression).toContain('utf8mb4_bin');
  });

  it('exports the status index in schema DDL', () => {
    const ddl = WorkflowsMySQL.getExportDDL().join('\n');
    expect(ddl).toContain('mastra_workflow_snapshot_status_idx');
    expect(ddl).toContain("'$.status'");
    expect(ddl).toContain('utf8mb4_bin');
  });

  it('lets the planner use the status index for the listWorkflowRuns query', async () => {
    const [rows] = await pool.query<any[]>(
      `EXPLAIN FORMAT=TRADITIONAL
       SELECT workflow_name, run_id, resourceId,
         JSON_MERGE_PATCH('{}', JSON_OBJECT('status', JSON_EXTRACT(snapshot, '$.status'), 'timestamp', JSON_EXTRACT(snapshot, '$.timestamp'))) AS snapshot,
         createdAt, updatedAt
       FROM ${TABLE_WORKFLOW_SNAPSHOT}
       WHERE \`workflow_name\` = ? AND JSON_EXTRACT(\`snapshot\`, '$.status') = ?
       ORDER BY \`createdAt\` DESC`,
      [workflowName, 'running'],
    );

    expect(rows[0]!.key ?? rows[0]!.KEY).toBe('mastra_workflow_snapshot_status_idx');
    expect(rows[0]!.type ?? rows[0]!.TYPE).toBe('ref');
  });

  it('lists only runs with the requested status', async () => {
    const running = await workflows.listWorkflowRuns({
      workflowName,
      status: 'running',
      perPage: false,
      summary: true,
    });
    expect(running.total).toBe(10);
    expect(running.runs).toHaveLength(10);
    expect(running.runs.every(run => (run.snapshot as any).status === 'running')).toBe(true);
    expect(running.runs.every(run => !('context' in (run.snapshot as any)))).toBe(true);

    const waiting = await workflows.listWorkflowRuns({
      workflowName,
      status: 'waiting',
      perPage: false,
      summary: true,
    });
    expect(waiting.total).toBe(10);
    expect(waiting.runs.every(run => (run.snapshot as any).status === 'waiting')).toBe(true);

    const upperCase = await workflows.listWorkflowRuns({ workflowName, status: 'RUNNING' as any, perPage: false });
    expect(upperCase.total).toBe(0);
  });

  it('adds the index to an existing table on the next init', async () => {
    await pool.query(`ALTER TABLE ${TABLE_WORKFLOW_SNAPSHOT} DROP INDEX mastra_workflow_snapshot_status_idx`);

    const upgradedStore = new MySQLStore({ ...ROOT_CONFIG, database, id: 'workflow-status-index-upgrade' });
    try {
      await upgradedStore.init();

      const [rows] = await pool.query<any[]>(
        `SELECT 1 FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
        [database, TABLE_WORKFLOW_SNAPSHOT, 'mastra_workflow_snapshot_status_idx'],
      );
      expect(rows).toHaveLength(1);
    } finally {
      await upgradedStore.close();
    }

    // A fresh store init finds the index in the schema snapshot and skips the DDL.
    const restartedStore = new MySQLStore({ ...ROOT_CONFIG, database, id: 'workflow-status-index-restart' });
    try {
      await expect(restartedStore.init()).resolves.toBeUndefined();
    } finally {
      await restartedStore.close();
    }
  });
});
