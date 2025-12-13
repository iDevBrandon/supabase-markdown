import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
}

export interface RelationshipInfo {
  foreignKeyName: string;
  columns: string[];
  isOneToOne: boolean;
  referencedRelation: string;
  referencedColumns: string[];
}

export interface TableInfo {
  name: string;
  schema: string;
  columns: ColumnInfo[];
  relationships: RelationshipInfo[];
}

export interface DatabaseSchema {
  schemas: Map<string, TableInfo[]>;
}

/**
 * Parse a database.types.ts file and extract schema information
 */
export function parseDatabaseTypes(filePath: string): DatabaseSchema {
  const absolutePath = path.resolve(filePath);

  if (!fs.existsSync(absolutePath)) {
    throw new Error(`File not found: ${absolutePath}`);
  }

  const sourceCode = fs.readFileSync(absolutePath, 'utf-8');
  const sourceFile = ts.createSourceFile(absolutePath, sourceCode, ts.ScriptTarget.Latest, true);

  const schemas = new Map<string, TableInfo[]>();

  // Find the Database type/interface
  ts.forEachChild(sourceFile, (node) => {
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      if (node.name.text === 'Database') {
        extractDatabaseSchemas(node, schemas);
      }
    }
  });

  return { schemas };
}

function extractDatabaseSchemas(
  node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration,
  schemas: Map<string, TableInfo[]>
): void {
  const type = ts.isTypeAliasDeclaration(node) ? node.type : node;

  if (!ts.isTypeLiteralNode(type) && !ts.isInterfaceDeclaration(type)) {
    return;
  }

  const members = ts.isTypeLiteralNode(type) ? type.members : type.members;

  members.forEach((member) => {
    if (ts.isPropertySignature(member) && member.name && ts.isIdentifier(member.name)) {
      const schemaName = member.name.text;

      // Skip internal properties
      if (schemaName.startsWith('__')) {
        return;
      }

      const tables: TableInfo[] = [];

      if (member.type && ts.isTypeLiteralNode(member.type)) {
        extractTablesFromSchema(schemaName, member.type, tables);
      }

      if (tables.length > 0) {
        schemas.set(schemaName, tables);
      }
    }
  });
}

function extractTablesFromSchema(
  schemaName: string,
  schemaType: ts.TypeLiteralNode,
  tables: TableInfo[]
): void {
  schemaType.members.forEach((member) => {
    if (ts.isPropertySignature(member) && member.name && ts.isIdentifier(member.name)) {
      const propertyName = member.name.text;

      // Look for the Tables or Views property
      if (
        (propertyName === 'Tables' || propertyName === 'Views') &&
        member.type &&
        ts.isTypeLiteralNode(member.type)
      ) {
        extractTables(schemaName, member.type, tables);
      }
    }
  });
}

function extractTables(
  schemaName: string,
  tablesType: ts.TypeLiteralNode,
  tables: TableInfo[]
): void {
  tablesType.members.forEach((member) => {
    if (ts.isPropertySignature(member) && member.name && ts.isIdentifier(member.name)) {
      const tableName = member.name.text;

      if (member.type && ts.isTypeLiteralNode(member.type)) {
        const tableInfo = extractTableInfo(schemaName, tableName, member.type);
        if (tableInfo) {
          tables.push(tableInfo);
        }
      }
    }
  });
}

function extractTableInfo(
  schemaName: string,
  tableName: string,
  tableType: ts.TypeLiteralNode
): TableInfo | null {
  let columns: ColumnInfo[] = [];
  let relationships: RelationshipInfo[] = [];

  tableType.members.forEach((member) => {
    if (ts.isPropertySignature(member) && member.name && ts.isIdentifier(member.name)) {
      const propertyName = member.name.text;

      if (propertyName === 'Row' && member.type && ts.isTypeLiteralNode(member.type)) {
        columns = extractColumns(member.type);
      } else if (propertyName === 'Relationships' && member.type) {
        relationships = extractRelationships(member.type);
      }
    }
  });

  if (columns.length === 0) {
    return null;
  }

  return {
    name: tableName,
    schema: schemaName,
    columns,
    relationships,
  };
}

function extractColumns(rowType: ts.TypeLiteralNode): ColumnInfo[] {
  const columns: ColumnInfo[] = [];

  rowType.members.forEach((member) => {
    if (ts.isPropertySignature(member) && member.name) {
      const columnName = member.name.getText();

      if (member.type) {
        const { type, nullable } = extractTypeInfo(member.type);
        columns.push({
          name: columnName,
          type,
          nullable,
        });
      }
    }
  });

  return columns;
}

function extractTypeInfo(typeNode: ts.TypeNode): { type: string; nullable: boolean } {
  let nullable = false;
  let baseType = 'unknown';

  // Check if it's a union type (e.g., string | null)
  if (ts.isUnionTypeNode(typeNode)) {
    const types = typeNode.types;
    const nonNullTypes = types.filter((t) => !isNullType(t));

    nullable = types.length > nonNullTypes.length;

    if (nonNullTypes.length > 0) {
      baseType = getTypeName(nonNullTypes[0]);
    }
  } else {
    baseType = getTypeName(typeNode);
  }

  return { type: baseType, nullable };
}

function isNullType(typeNode: ts.TypeNode): boolean {
  return (
    typeNode.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isLiteralTypeNode(typeNode) && typeNode.literal.kind === ts.SyntaxKind.NullKeyword)
  );
}

function getTypeName(typeNode: ts.TypeNode): string {
  if (ts.isArrayTypeNode(typeNode)) {
    return getTypeName(typeNode.elementType) + '[]';
  }

  switch (typeNode.kind) {
    case ts.SyntaxKind.StringKeyword:
      return 'string';
    case ts.SyntaxKind.NumberKeyword:
      return 'number';
    case ts.SyntaxKind.BooleanKeyword:
      return 'boolean';
    case ts.SyntaxKind.AnyKeyword:
      return 'Json';
    default:
      if (ts.isTypeReferenceNode(typeNode)) {
        return typeNode.typeName.getText();
      }
      return typeNode.getText();
  }
}

function extractRelationships(relationshipsType: ts.TypeNode): RelationshipInfo[] {
  const relationships: RelationshipInfo[] = [];

  // Relationships is typically an array type
  if (ts.isArrayTypeNode(relationshipsType)) {
    // The element type should be a type literal with relationship properties
    const elementType = relationshipsType.elementType;

    if (ts.isTypeLiteralNode(elementType)) {
      // This is a single relationship definition, but we need to handle the actual array
      // In practice, we need to parse the actual relationship objects
      // For now, we'll return empty and handle this in a more sophisticated way
    }
  } else if (ts.isTupleTypeNode(relationshipsType)) {
    // Handle tuple type (array of specific relationship objects)
    relationshipsType.elements.forEach((element) => {
      if (ts.isTypeLiteralNode(element)) {
        const relationship = extractRelationshipFromLiteral(element);
        if (relationship) {
          relationships.push(relationship);
        }
      }
    });
  }

  return relationships;
}

function extractRelationshipFromLiteral(literal: ts.TypeLiteralNode): RelationshipInfo | null {
  let foreignKeyName = '';
  let columns: string[] = [];
  let isOneToOne = false;
  let referencedRelation = '';
  let referencedColumns: string[] = [];

  literal.members.forEach((member) => {
    if (ts.isPropertySignature(member) && member.name) {
      const propName = member.name.getText();
      const propValue = member.type;

      if (!propValue) return;

      switch (propName) {
        case 'foreignKeyName':
          if (ts.isLiteralTypeNode(propValue) && ts.isStringLiteral(propValue.literal)) {
            foreignKeyName = propValue.literal.text;
          }
          break;
        case 'columns':
          columns = extractStringArray(propValue);
          break;
        case 'isOneToOne':
          if (ts.isLiteralTypeNode(propValue)) {
            isOneToOne = propValue.literal.kind === ts.SyntaxKind.TrueKeyword;
          }
          break;
        case 'referencedRelation':
          if (ts.isLiteralTypeNode(propValue) && ts.isStringLiteral(propValue.literal)) {
            referencedRelation = propValue.literal.text;
          }
          break;
        case 'referencedColumns':
          referencedColumns = extractStringArray(propValue);
          break;
      }
    }
  });

  if (foreignKeyName && columns.length > 0 && referencedRelation && referencedColumns.length > 0) {
    return {
      foreignKeyName,
      columns,
      isOneToOne,
      referencedRelation,
      referencedColumns,
    };
  }

  return null;
}

function extractStringArray(typeNode: ts.TypeNode): string[] {
  const result: string[] = [];

  if (ts.isTupleTypeNode(typeNode)) {
    typeNode.elements.forEach((element) => {
      if (ts.isLiteralTypeNode(element) && ts.isStringLiteral(element.literal)) {
        result.push(element.literal.text);
      }
    });
  }

  return result;
}
