import { describe, expect, it } from 'vitest';
import { mysqlDefault } from '../../src/services/connectDb.js';

/**
 * MySQL 8's information_schema.COLUMNS, as a site hosted elsewhere sends it (COLUMN_DEFAULT and
 * EXTRA as MySQL 8.0 gives them for these columns), and the default as SQL that sets it again.
 */
const column = (type: string, kind: string, d: string | null, extra = '') => mysqlDefault({ type, kind, default: d, extra });

describe('a MySQL default, as the structure form writes it back', () => {
  it('quotes text, and keeps numbers, BIT and binary literals as they are', () => {
    expect(column('varchar(20)', 'text', "it's \\ x").default).toBe("'it''s \\\\ x'");
    expect(column('enum(\'a\',\'b\')', 'text', 'b').default).toBe("'b'");
    expect(column('date', 'date', '2020-01-02').default).toBe("'2020-01-02'");
    expect(column('decimal(6,2)', 'number', '-1.50').default).toBe('-1.50');
    expect(column('bit(1)', 'binary', "b'1'").default).toBe("b'1'");
    expect(column('bit(8)', 'binary', "b'101'").default).toBe("b'101'");
    expect(column('varbinary(8)', 'binary', '0x41').default).toBe('0x41');
    // Text that only looks like a literal is text.
    expect(column('varchar(20)', 'text', "b'1'").default).toBe("'b''1'''");
    expect(column('varchar(20)', 'text', '0x41').default).toBe("'0x41'");
  });

  it('puts an expression in the parentheses MySQL wants, with its own quotes back', () => {
    expect(column('varchar(36)', 'text', 'uuid()', 'DEFAULT_GENERATED')).toMatchObject({ default: '(uuid())', extra: '' });
    expect(column('int', 'number', '(1 + 2)', 'DEFAULT_GENERATED').default).toBe('((1 + 2))');
    expect(column('text', 'text', "_utf8mb4\\'it\\\\\\'s\\'", 'DEFAULT_GENERATED').default).toBe("(_utf8mb4'it\\'s')");
    expect(column('text', 'text', "concat(_utf8mb4\\'a\\\\\\\\b\\',_utf8mb4\\'c\\')", 'DEFAULT_GENERATED').default).toBe("(concat(_utf8mb4'a\\\\b',_utf8mb4'c'))");
    expect(column('blob', 'binary', '0x4142', 'DEFAULT_GENERATED').default).toBe('(0x4142)');
  });

  it('keeps CURRENT_TIMESTAMP bare, and the rest of EXTRA', () => {
    expect(column('timestamp(3)', 'date', 'CURRENT_TIMESTAMP(3)', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)')).toMatchObject({
      default: 'CURRENT_TIMESTAMP(3)',
      extra: 'on update CURRENT_TIMESTAMP(3)',
    });
    // MySQL 5.7 does not mark it.
    expect(column('datetime', 'date', 'CURRENT_TIMESTAMP').default).toBe('CURRENT_TIMESTAMP');
    expect(column('int', 'number', null, 'auto_increment')).toMatchObject({ default: null, extra: 'auto_increment' });
  });
});
