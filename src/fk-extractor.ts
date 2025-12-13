import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { RelationshipInfo } from './type-parser';

export interface PgForeignKey {
  fk_name: string;
  source_schema: string;
  source_table: string;
  source_columns: string[];
  target_schema: string;
  target_table: string;
  target_columns: string[];
  is_deferrable: boolean;
  is_deferred: boolean;
}

export interface FKExtractionConfig {
  supabaseUrl?: string;
  serviceRoleKey?: string;
  connectionString?: string;
  includeSchemas?: string[];
  excludeSchemas?: string[];
  manualRelations?: ManualRelation[];
}

export interface ManualRelation {
  foreignKeyName: string;
  sourceSchema: string;
  sourceTable: string;
  sourceColumns: string[];
  targetSchema: string;
  targetTable: string;
  targetColumns: string[];
  isOneToOne?: boolean;
}

/**
 * Extract foreign key relationships from pg_catalog using Supabase connection
 * This provides enhanced FK tracking beyond what's in database.types.ts
 */
export class ForeignKeyExtractor {
  private supabase: SupabaseClient | null = null;
  private config: FKExtractionConfig;

  constructor(config: FKExtractionConfig = {}) {
    this.config = config;

    // Initialize Supabase client if credentials provided
    if (config.supabaseUrl && config.serviceRoleKey) {
      this.supabase = createClient(config.supabaseUrl, config.serviceRoleKey);
    }
  }

  /**
   * Extract all foreign key relationships
   * Returns combination of pg_catalog FKs (if available) and manual relations
   */
  async extractForeignKeys(): Promise<PgForeignKey[]> {
    const foreignKeys: PgForeignKey[] = [];

    // Add manual relations first
    if (this.config.manualRelations) {
      foreignKeys.push(...this.convertManualRelations(this.config.manualRelations));
    }

    // Add pg_catalog FKs via direct connection if available
    if (this.config.connectionString) {
      try {
        console.log('🔗 Connecting to database via pg driver...');
        const pgForeignKeys = await this.extractFromPgCatalogDirect();
        foreignKeys.push(...pgForeignKeys);
      } catch (error) {
        console.warn('Failed to query pg_catalog via direct connection:', error);
      }
    }
    // Fallback to Supabase API if available and no direct pg connection
    else if (this.supabase) {
      try {
        const pgForeignKeys = await this.queryPgCatalogForeignKeys();
        foreignKeys.push(...pgForeignKeys);
      } catch (error) {
        console.warn('Failed to query pg_catalog foreign keys:', error);
        console.warn('Continuing with manual relations only...');
      }
    }

    return this.filterForeignKeys(foreignKeys);
  }

  /**
   * Query pg_catalog directly using pg driver
   * This retrieves complete relationship data including cross-schema FKs
   */
  private async extractFromPgCatalogDirect(): Promise<PgForeignKey[]> {
    if (!this.config.connectionString) {
      return [];
    }

    const { Client } = await import('pg');

    // Parse connection string to handle potential SSL requirements for Supabase
    const connectionConfig: any = {
      connectionString: this.config.connectionString,
    };

    // If it looks like a supabase url, ensure SSL is on
    if (
      this.config.connectionString.includes('supabase.co') ||
      this.config.connectionString.includes('supabase.com')
    ) {
      connectionConfig.ssl = { rejectUnauthorized: false };
    }

    const client = new Client(connectionConfig);

    try {
      await client.connect();

      const query = `
        SELECT
            con.conname AS fk_name,
            ns.nspname AS source_schema,
            cl.relname AS source_table,
            array_agg(a.attname::text ORDER BY array_position(con.conkey, a.attnum)) AS source_columns,
            ns_target.nspname AS target_schema,
            cl_target.relname AS target_table,
            array_agg(a_target.attname::text ORDER BY array_position(con.confkey, a_target.attnum)) AS target_columns
        FROM pg_constraint con
        JOIN pg_class cl ON con.conrelid = cl.oid
        JOIN pg_namespace ns ON cl.relnamespace = ns.oid
        JOIN pg_class cl_target ON con.confrelid = cl_target.oid
        JOIN pg_namespace ns_target ON cl_target.relnamespace = ns_target.oid
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
        JOIN pg_attribute a_target ON a_target.attrelid = con.confrelid AND a_target.attnum = ANY(con.confkey)
        WHERE con.contype = 'f'
        GROUP BY con.conname, ns.nspname, cl.relname, ns_target.nspname, cl_target.relname, con.conkey, con.confkey
      `;

      const res = await client.query(query);

      return res.rows.map((row) => ({
        fk_name: row.fk_name,
        source_schema: row.source_schema,
        source_table: row.source_table,
        source_columns: row.source_columns,
        target_schema: row.target_schema,
        target_table: row.target_table,
        target_columns: row.target_columns,
        is_deferrable: false,
        is_deferred: false,
      }));
    } catch (err: any) {
      if (err.code === 'ENOTFOUND' && this.config.connectionString?.includes('supabase.co')) {
        console.error('\n❌ Connection Failed: The database host could not be resolved.');
        console.error('   This usually happens because the direct database URL is IPv6-only.');
        console.error('\n💡 SUGGESTION: Use the Connection Pooler URL instead.');
        console.error(
          '   1. Go to Supabase Dashboard -> Database -> Connect -> Connection Pooling'
        );
        console.error('   2. Copy the URI (Mode: Transaction, Port: 6543)');
        console.error('   3. Update your DATABASE_URL in .env');
        console.error(
          '   Example: postgres://[user]:[pass]@aws-0-[region].pooler.supabase.com:6543/postgres\n'
        );
      } else {
        console.error('Error querying pg_catalog:', err);
      }
      throw err;
    } finally {
      await client.end().catch(() => {});
    }
  }

  /**
   * Convert PgForeignKey format to RelationshipInfo format for compatibility
   */
  convertToRelationshipInfo(pgForeignKeys: PgForeignKey[]): RelationshipInfo[] {
    return pgForeignKeys.map((fk) => ({
      foreignKeyName: fk.fk_name,
      columns: fk.source_columns,
      isOneToOne: this.determineIsOneToOne(fk),
      referencedRelation: `${fk.target_schema}.${fk.target_table}`,
      referencedColumns: fk.target_columns,
    }));
  }

  /**
   * Query pg_catalog for foreign key constraints using information_schema
   * This is safer than direct pg_catalog access and works with service role
   */
  /**
   * Query pg_catalog for foreign key constraints using information_schema
   * This is safer than direct pg_catalog access and works with service role
   */
  private async queryPgCatalogForeignKeys(): Promise<PgForeignKey[]> {
    if (!this.supabase) {
      throw new Error('Supabase client not initialized');
    }

    try {
      console.log('🔗 Fetching foreign key metadata from information_schema...');

      // 1. Get all referential constraints (links FKs to their target PK/Unique constraints)
      const { data: refConstraints, error: refError } = await this.supabase
        .from('information_schema.referential_constraints')
        .select('*')
        .limit(10000);

      if (refError) {
        throw new Error(`Failed to fetch referential_constraints: ${refError.message}`);
      }

      if (!refConstraints || refConstraints.length === 0) {
        return [];
      }

      // 2. Get all key column usages (columns for both FKs and PKs)
      // We need this to map constraint names to actual columns
      const { data: keyColumnUsage, error: kcuError } = await this.supabase
        .from('information_schema.key_column_usage')
        .select('constraint_name, table_schema, table_name, column_name, ordinal_position')
        .limit(10000);

      if (kcuError) {
        throw new Error(`Failed to fetch key_column_usage: ${kcuError.message}`);
      }

      if (!keyColumnUsage) {
        return [];
      }

      // Group columns by constraint name for O(1) lookup
      const columnsByConstraint = new Map<string, any[]>();
      keyColumnUsage.forEach((col) => {
        if (!columnsByConstraint.has(col.constraint_name)) {
          columnsByConstraint.set(col.constraint_name, []);
        }
        columnsByConstraint.get(col.constraint_name)!.push(col);
      });

      // Sort columns by ordinal_position
      columnsByConstraint.forEach((cols) => {
        cols.sort((a, b) => a.ordinal_position - b.ordinal_position);
      });

      const foreignKeys: PgForeignKey[] = [];

      // 3. Join in memory
      for (const ref of refConstraints) {
        const constraintName = ref.constraint_name;
        const uniqueConstraintName = ref.unique_constraint_name;

        const sourceCols = columnsByConstraint.get(constraintName);
        const targetCols = columnsByConstraint.get(uniqueConstraintName);

        if (sourceCols && targetCols) {
          const sourceSchema = sourceCols[0].table_schema;
          const sourceTable = sourceCols[0].table_name;
          const targetSchema = targetCols[0].table_schema;
          const targetTable = targetCols[0].table_name;

          foreignKeys.push({
            fk_name: constraintName,
            source_schema: sourceSchema,
            source_table: sourceTable,
            source_columns: sourceCols.map((c) => c.column_name),
            target_schema: targetSchema,
            target_table: targetTable,
            target_columns: targetCols.map((c) => c.column_name),
            is_deferrable: false,
            is_deferred: false,
          });
        }
      }

      return foreignKeys;
    } catch (error) {
      console.warn('Could not access information_schema via Supabase API:', error);
      console.warn('Falling back to manual relations only...');
      return [];
    }
  }

  /**
   * Convert manual relations to PgForeignKey format
   */
  private convertManualRelations(manualRelations: ManualRelation[]): PgForeignKey[] {
    return manualRelations.map((rel) => ({
      fk_name: rel.foreignKeyName,
      source_schema: rel.sourceSchema,
      source_table: rel.sourceTable,
      source_columns: rel.sourceColumns,
      target_schema: rel.targetSchema,
      target_table: rel.targetTable,
      target_columns: rel.targetColumns,
      is_deferrable: false,
      is_deferred: false,
    }));
  }

  /**
   * Filter foreign keys based on configuration
   */
  private filterForeignKeys(foreignKeys: PgForeignKey[]): PgForeignKey[] {
    return foreignKeys.filter((fk) => {
      // Include schema filter
      if (this.config.includeSchemas && this.config.includeSchemas.length > 0) {
        if (!this.config.includeSchemas.includes(fk.source_schema)) {
          return false;
        }
      }

      // Exclude schema filter
      if (this.config.excludeSchemas && this.config.excludeSchemas.length > 0) {
        if (this.config.excludeSchemas.includes(fk.source_schema)) {
          return false;
        }
      }

      return true;
    });
  }

  /**
   * Attempt to determine if a foreign key represents a one-to-one relationship
   * This is a heuristic and may not be 100% accurate
   */
  public determineIsOneToOne(fk: PgForeignKey): boolean {
    // Simple heuristic: if FK column name suggests uniqueness
    const suggestsOneToOne = fk.source_columns.some(
      (col) => col.includes('unique') || col === fk.target_columns[0] // Direct reference to PK
    );

    return suggestsOneToOne;
  }
}

/**
 * Load manual relations from manualRelations.json if it exists
 */
export function loadManualRelations(projectRoot: string = process.cwd()): ManualRelation[] {
  const fs = require('fs');
  const path = require('path');

  const manualRelationsPath = path.join(projectRoot, 'manualRelations.json');

  if (!fs.existsSync(manualRelationsPath)) {
    return [];
  }

  try {
    const content = fs.readFileSync(manualRelationsPath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    console.warn(`Failed to load manual relations: ${error}`);
    return [];
  }
}
