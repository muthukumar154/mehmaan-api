import { splitStatements } from '../../db/apply-kb-schema';
import { assert, assertEqual } from '../assert';

/**
 * The KB DDL is applied by splitting a file into statements. A bad split either
 * drops DDL silently or sends two statements to a driver that only accepts one,
 * so the splitter is tested directly.
 */
export const kbSqlCase = {
  name: 'kb-sql',
  run(): void {
    assertEqual(splitStatements('CREATE TABLE a (id int);').length, 1, 'single trailing statement');

    const two = splitStatements('CREATE TABLE a (id int); CREATE TABLE b (id int);');
    assertEqual(two.length, 2, 'two statements');
    assert(two[1].startsWith('CREATE TABLE b'), 'second statement intact');

    // Semicolons inside string literals must not split.
    const literal = splitStatements("INSERT INTO t VALUES ('a;b');");
    assertEqual(literal.length, 1, 'semicolon inside a string literal');

    // Comments are dropped, not emitted as statements.
    const commented = splitStatements(
      ['-- leading comment', 'CREATE TABLE c (id int);', '-- trailing', ''].join('\n'),
    );
    assertEqual(commented.length, 1, 'line comments dropped');
    assert(commented[0].startsWith('CREATE TABLE c'), 'comment text removed');

    // Block comments are dropped too.
    const block = splitStatements('/* note; with semicolon */ CREATE EXTENSION vector;');
    assertEqual(block.length, 1, 'block comment dropped');
    assert(block[0].startsWith('CREATE EXTENSION'), 'block comment removed');

    // Dollar-quoted bodies keep their semicolons.
    const dollar = splitStatements(
      'CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql;',
    );
    assertEqual(dollar.length, 1, 'dollar-quoted body');
    assert(dollar[0].includes('SELECT 1;'), 'dollar body preserved');

    // Escaped single quote inside a literal.
    const escaped = splitStatements("INSERT INTO t VALUES ('it''s; fine');");
    assertEqual(escaped.length, 1, 'escaped quote inside literal');

    // Empty input and whitespace-only input produce nothing.
    assertEqual(splitStatements('').length, 0, 'empty input');
    assertEqual(splitStatements('   \n\t ').length, 0, 'whitespace only');
  },
};
