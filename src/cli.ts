#!/usr/bin/env node

import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { ForeignKeyExtractor, loadManualRelations, PgForeignKey } from './fk-extractor';
import {
  generateCompleteOverview,
  generateERDDiagram,
  generateMarkdownDocumentation,
} from './markdown-generator';
import { DatabaseSchema, parseDatabaseTypes, TableInfo } from './type-parser';

// Load .env from the current working directory (consuming project)
dotenv.config({ path: path.join(process.cwd(), '.env') });

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // Parse command line arguments
  let typesFilePath = 'database.types.ts';
  let outputDir = './docs';
  let outputFile: string | null = null;
  let generateSeparateFiles = true;
  let supabaseUrl: string | undefined =
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  let serviceRoleKey: string | undefined = process.env.SUPABASE_SERVICE_ROLE_KEY;
  let connectionString: string | undefined =
    process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;
  let fkFile: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--types-file' || arg === '-t') {
      typesFilePath = args[++i];
    } else if (arg === '--output' || arg === '-o') {
      const nextArg = args[++i];
      if (nextArg.endsWith('.md')) {
        outputFile = nextArg;
        generateSeparateFiles = false;
      } else {
        outputDir = nextArg;
      }
    } else if (arg === '--supabase-url') {
      supabaseUrl = args[++i];
    } else if (arg === '--service-role-key') {
      serviceRoleKey = args[++i];
    } else if (arg === '--db-url') {
      connectionString = args[++i];
    } else if (arg === '--fk-file') {
      fkFile = args[++i];
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (!arg.startsWith('-')) {
      // First positional argument is the types file or output directory
      if (arg.endsWith('.ts')) {
        typesFilePath = arg;
      } else {
        outputDir = arg;
      }
    }
  }

  try {
    console.log('🚀 Generating Supabase markdown documentation...\n');

    // Resolve the types file path relative to cwd
    const resolvedTypesPath = path.resolve(process.cwd(), typesFilePath);

    if (!fs.existsSync(resolvedTypesPath)) {
      console.error(`❌ Error: database.types.ts file not found at: ${resolvedTypesPath}`);
      console.error('\nPlease ensure you have generated your database types using:');
      console.error('  npx supabase gen types typescript --local > database.types.ts');
      console.error('\nOr specify a custom path:');
      console.error('  npx supabase-markdown --types-file ./path/to/database.types.ts');
      process.exit(1);
    }

    console.log(`📖 Parsing: ${resolvedTypesPath}`);

    // Parse the database types file
    const schema = parseDatabaseTypes(resolvedTypesPath);

    // Extract enhanced foreign keys if Supabase connection provided
    let enhancedSchema = schema;
    if ((supabaseUrl && serviceRoleKey) || connectionString) {
      console.log('🔗 Extracting enhanced foreign key relationships...');

      const manualRelations = fkFile
        ? loadManualRelations(path.dirname(path.resolve(fkFile)))
        : loadManualRelations();

      const fkExtractor = new ForeignKeyExtractor({
        supabaseUrl,
        serviceRoleKey,
        connectionString,
        manualRelations,
      });

      try {
        const pgForeignKeys = await fkExtractor.extractForeignKeys();
        enhancedSchema = enhanceSchemaWithForeignKeys(schema, fkExtractor, pgForeignKeys);
        console.log(
          `✅ Enhanced with ${pgForeignKeys.length} additional foreign key relationships`
        );
      } catch (error) {
        console.warn(
          '⚠️  Failed to extract enhanced foreign keys:',
          error instanceof Error ? error.message : String(error)
        );
        console.warn('Continuing with basic schema...');
      }
    } else if (fkFile || fs.existsSync(path.join(process.cwd(), 'manualRelations.json'))) {
      console.log('📄 Loading manual foreign key relationships...');

      const manualRelations = fkFile
        ? loadManualRelations(path.dirname(path.resolve(fkFile)))
        : loadManualRelations();

      if (manualRelations.length > 0) {
        const fkExtractor = new ForeignKeyExtractor({ manualRelations });
        const pgForeignKeys = await fkExtractor.extractForeignKeys();
        enhancedSchema = enhanceSchemaWithForeignKeys(schema, fkExtractor, pgForeignKeys);
        console.log(`✅ Enhanced with ${manualRelations.length} manual foreign key relationships`);
      }
    }

    const schemaCount = enhancedSchema.schemas.size;
    const tableCount = Array.from(enhancedSchema.schemas.values()).reduce(
      (sum, tables) => sum + tables.length,
      0
    );

    console.log(`✅ Found ${schemaCount} schema(s) with ${tableCount} table(s)\n`);

    if (generateSeparateFiles) {
      // Generate separate files for schema and ERD
      const resolvedOutputDir = path.resolve(process.cwd(), outputDir);

      if (!fs.existsSync(resolvedOutputDir)) {
        fs.mkdirSync(resolvedOutputDir, { recursive: true });
      }

      // Generate schema documentation
      const schemaDoc = generateMarkdownDocumentation(enhancedSchema);
      const schemaPath = path.join(resolvedOutputDir, 'database-schema.md');
      fs.writeFileSync(schemaPath, schemaDoc, 'utf-8');
      console.log(`✅ Generated schema documentation: ${schemaPath}`);

      // Generate ERD diagram
      const erdDoc = generateERDDiagram(enhancedSchema);
      const erdPath = path.join(resolvedOutputDir, 'ERD.md');
      fs.writeFileSync(erdPath, erdDoc, 'utf-8');
      console.log(`✅ Generated ERD diagram: ${erdPath}`);
    } else {
      // Generate single combined file
      const completeDoc = generateCompleteOverview(enhancedSchema);
      const resolvedOutputFile = path.resolve(process.cwd(), outputFile!);

      const outputDirPath = path.dirname(resolvedOutputFile);
      if (!fs.existsSync(outputDirPath)) {
        fs.mkdirSync(outputDirPath, { recursive: true });
      }

      fs.writeFileSync(resolvedOutputFile, completeDoc, 'utf-8');
      console.log(`✅ Generated complete overview: ${resolvedOutputFile}`);
    }

    console.log('\n✨ Generation completed successfully!');
  } catch (error) {
    // ...
  }
}

function enhanceSchemaWithForeignKeys(
  schema: DatabaseSchema,
  fkExtractor: ForeignKeyExtractor,
  pgForeignKeys: PgForeignKey[]
): DatabaseSchema {
  // Deep copy schema to avoid mutating original
  const enhancedSchemas = new Map<string, TableInfo[]>();
  schema.schemas.forEach((tables, key) => {
    enhancedSchemas.set(key, [...tables]);
  });

  // Helper to ensure table exists
  const ensureTableExists = (s: string, t: string) => {
    if (!enhancedSchemas.has(s)) {
      enhancedSchemas.set(s, []);
    }
    const schemaTables = enhancedSchemas.get(s)!;
    if (!schemaTables.find((table) => table.name === t)) {
      // Create stub table
      schemaTables.push({
        name: t,
        schema: s, // Add required schema property
        columns: [{ name: 'id', type: 'text', nullable: false }], // Default stub column
        relationships: [],
      });
    }
  };

  // Create a map of additional relationships by source table
  const relationshipsByTable = new Map<string, Map<string, any[]>>();

  // Helper to check if a table exists in the original schema (defined in types file)
  const isTableInTypes = (s: string, t: string) => {
    return schema.schemas.get(s)?.some((table) => table.name === t) ?? false;
  };

  pgForeignKeys.forEach((fk) => {
    // FILTER: Only include relationship if at least one side is a table defined in our types.
    // This prunes purely internal system relationships (e.g. auth.sessions -> auth.users)
    // unless they are explicitly in the types file.
    const isSourceInTypes = isTableInTypes(fk.source_schema, fk.source_table);
    const isTargetInTypes = isTableInTypes(fk.target_schema, fk.target_table);

    if (!isSourceInTypes && !isTargetInTypes) {
      // Skip if neither side is in our project types
      return;
    }

    // Ensure both source and target tables exist in our schema
    // This handles system tables (auth.users) or other schemas not in database.types.ts
    ensureTableExists(fk.source_schema, fk.source_table);
    ensureTableExists(fk.target_schema, fk.target_table);

    const sourceSchema = fk.source_schema;
    const sourceTable = fk.source_table;

    // Convert to RelationshipInfo format
    const relationship = {
      foreignKeyName: fk.fk_name,
      columns: fk.source_columns,
      isOneToOne: fkExtractor.determineIsOneToOne(fk),
      referencedRelation: `${fk.target_schema}.${fk.target_table}`,
      referencedColumns: fk.target_columns,
    };

    if (!relationshipsByTable.has(sourceSchema)) {
      relationshipsByTable.set(sourceSchema, new Map());
    }

    const schemaMap = relationshipsByTable.get(sourceSchema)!;
    if (!schemaMap.has(sourceTable)) {
      schemaMap.set(sourceTable, []);
    }

    schemaMap.get(sourceTable)!.push(relationship);
  });

  // Apply relationships
  enhancedSchemas.forEach((tables, schemaName) => {
    // We map over the array but need to update the array in place or return new one
    // Since we're iterating the map, we can just replace the entry
    const updatedTables = tables.map((table) => {
      const additionalRels = relationshipsByTable.get(schemaName)?.get(table.name) || [];

      const existingFkNames = new Set(table.relationships.map((r) => r.foreignKeyName));
      const newRelationships = additionalRels.filter(
        (rel) => !existingFkNames.has(rel.foreignKeyName)
      );

      return {
        ...table,
        relationships: [...table.relationships, ...newRelationships],
      };
    });

    enhancedSchemas.set(schemaName, updatedTables);
  });

  return { schemas: enhancedSchemas };
}

function printHelp(): void {
  console.log(`
supabase-markdown - Generate markdown documentation from database.types.ts

Usage:
  npx supabase-markdown [options]

Options:
  -t, --types-file <path>      Path to database.types.ts file (default: ./database.types.ts)
  -o, --output <path>          Output directory or file path (default: ./docs)
      --supabase-url <url>     Supabase project URL for enhanced FK tracking
      --service-role-key <key> Supabase service role key for pg_catalog access
      --fk-file <path>         Path to manualRelations.json file
  -h, --help                   Show this help message

Examples:
  # Generate docs to ./docs directory
  npx supabase-markdown

  # Use custom types file
  npx supabase-markdown --types-file ./src/types/database.types.ts

  # Generate to custom directory
  npx supabase-markdown --output ./documentation

  # Generate single combined file
  npx supabase-markdown --output ./database-overview.md
  
  # Enhanced FK tracking with Supabase connection
  npx supabase-markdown --supabase-url https://your-project.supabase.co --service-role-key your-service-key
  
  # Use manual relations file
  npx supabase-markdown --fk-file ./foreign-keys.json

Environment Variables:
  SUPABASE_URL              Your Supabase project URL (overridden by --supabase-url)
  SUPABASE_SERVICE_ROLE_KEY Service role key for enhanced FK tracking (overridden by --service-role-key)

Note: This tool reads from database.types.ts files generated by Supabase CLI.
Generate your types first with:
  npx supabase gen types typescript --local > database.types.ts
`);
}

main();
