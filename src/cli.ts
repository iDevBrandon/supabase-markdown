#!/usr/bin/env node

import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import {
  generateCompleteOverview,
  generateERDDiagram,
  generateMarkdownDocumentation,
} from './markdown-generator';
import { parseDatabaseTypes } from './type-parser';

// Load .env from the current working directory (consuming project)
dotenv.config({ path: path.join(process.cwd(), '.env') });

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // Parse command line arguments
  let typesFilePath = 'database.types.ts';
  let outputDir = './docs';
  let outputFile: string | null = null;
  let generateSeparateFiles = true;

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

    const schemaCount = schema.schemas.size;
    const tableCount = Array.from(schema.schemas.values()).reduce(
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
      const schemaDoc = generateMarkdownDocumentation(schema);
      const schemaPath = path.join(resolvedOutputDir, 'database-schema.md');
      fs.writeFileSync(schemaPath, schemaDoc, 'utf-8');
      console.log(`✅ Generated schema documentation: ${schemaPath}`);

      // Generate ERD diagram
      const erdDoc = generateERDDiagram(schema);
      const erdPath = path.join(resolvedOutputDir, 'ERD.md');
      fs.writeFileSync(erdPath, erdDoc, 'utf-8');
      console.log(`✅ Generated ERD diagram: ${erdPath}`);
    } else {
      // Generate single combined file
      const completeDoc = generateCompleteOverview(schema);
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
    console.error('❌ Generation failed:', error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.stack) {
      console.error('\nStack trace:', error.stack);
    }
    process.exit(1);
  }
}

function printHelp(): void {
  console.log(`
supabase-markdown - Generate markdown documentation from database.types.ts

Usage:
  npx supabase-markdown [options]

Options:
  -t, --types-file <path>   Path to database.types.ts file (default: ./database.types.ts)
  -o, --output <path>       Output directory or file path (default: ./docs)
  -h, --help                Show this help message

Examples:
  # Generate docs to ./docs directory
  npx supabase-markdown

  # Use custom types file
  npx supabase-markdown --types-file ./src/types/database.types.ts

  # Generate to custom directory
  npx supabase-markdown --output ./documentation

  # Generate single combined file
  npx supabase-markdown --output ./database-overview.md

Environment Variables:
  SUPABASE_URL              Your Supabase project URL (optional, for reference)
  SUPABASE_ANON_KEY         Your Supabase anon key (optional, for reference)

Note: This tool reads from database.types.ts files generated by Supabase CLI.
Generate your types first with:
  npx supabase gen types typescript --local > database.types.ts
`);
}

main();
