import { describe, expect, it } from 'vitest';
import { formatRustHdlDiagnostic, validateHdlSource } from '../src/core/hdlDiagnostics';

describe('SchaltFlow Logic — Rust-Style HDL Diagnostics & Strict Compile Checks', () => {
  it('points missing semicolon after `timescale & comments to the exact line/column with Rust snippet & help', () => {
    const src = [
      '// Header comment 1', // line 1
      '// Header comment 2', // line 2
      '`timescale 1ns/1ps', // line 3
      '', // line 4
      'module top (', // line 5
      '  input logic a,', // line 6
      '  output logic y', // line 7
      ');', // line 8
      '  assign y = a', // line 9 (missing semicolon HERE)
      '', // line 10
      'endmodule', // line 11
    ].join('\n');

    const diags = validateHdlSource(src);
    const err = diags.find((d) => d.severity === 'error');
    expect(err).toBeDefined();
    expect(err!.line).toBe(9);
    expect(err!.column).toBeGreaterThanOrEqual(14);
    expect(err!.code).toBe('E0001');
    expect(err!.help).toContain(';');

    const rust = formatRustHdlDiagnostic(err!, src, 'top.sv');
    expect(rust.location).toMatch(/^top\.sv:9:\d+$/);
    expect(rust.lineText).toBe('  assign y = a');
    expect(rust.caretPadding).toBeGreaterThanOrEqual(13);
    expect(rust.help).toContain(';');
  });

  it('rejects stray top-level typo tokens (`moduel`), invalid numeric literals, duplicate decls, and input writes', () => {
    const typoMod = `moduel broken;
  logic a;
endmodule
`;
    const typoDiags = validateHdlSource(typoMod);
    expect(
      typoDiags.some((d) => d.severity === 'error' && d.line === 1 && d.help?.includes('module')),
    ).toBe(true);

    const badLit = `module bad_lit (input logic a, output logic [3:0] y);
  assign y = 4'b1020;
endmodule
`;
    const litDiags = validateHdlSource(badLit);
    expect(litDiags.some((d) => d.severity === 'error' && d.line === 2 && d.code === 'E0004')).toBe(
      true,
    );

    const strictChecks = `module top (
  input logic clk_in,
  output logic out_y
);
  logic data_val;
  logic data_val;
  assign clk_in = 1'b0;
  assign out_y = data_vall;
endmodule
`;
    const diags = validateHdlSource(strictChecks);
    expect(
      diags.some(
        (d) => d.severity === 'error' && d.code === 'E0102' && d.message.includes('data_val'),
      ),
    ).toBe(true);
    expect(
      diags.some(
        (d) => d.severity === 'error' && d.code === 'E0106' && d.message.includes('clk_in'),
      ),
    ).toBe(true);
    expect(
      diags.some(
        (d) =>
          d.severity === 'error' &&
          d.code === 'E0107' &&
          d.message.includes('data_vall') &&
          d.help?.includes('data_val'),
      ),
    ).toBe(true);
  });

  it('catches missing semicolon and malformed statements inside always_comb / always_ff blocks', () => {
    const missingSemiInAlways = [
      'module m (input logic a, input logic b, output logic y, output logic z);',
      '  always_comb begin',
      '    y = a',
      '    z = b;',
      '  end',
      'endmodule',
    ].join('\n');
    const d1 = validateHdlSource(missingSemiInAlways);
    expect(d1.some((d) => d.severity === 'error' && d.line === 3 && d.help?.includes(';'))).toBe(
      true,
    );

    const badStmtInAlways = [
      'module m (input logic a, input logic b, output logic y);',
      '  always_comb begin',
      '    a b;',
      '    y = a;',
      '  end',
      'endmodule',
    ].join('\n');
    const d2 = validateHdlSource(badStmtInAlways);
    expect(d2.some((d) => d.severity === 'error' && d.line === 3)).toBe(true);
  });

  it('rejects missing commas between parameter declarations in #(...) and module body, and between ports', () => {
    const missingParamCommaHeader = [
      'module m #(', // 1
      '  parameter int A = 8', // 2 (missing comma!)
      '  parameter int B = 16', // 3
      ') (', // 4
      '  input logic [A-1:0] x,', // 5
      '  output logic [B-1:0] y', // 6
      ');', // 7
      '  assign y = x;', // 8
      'endmodule', // 9
    ].join('\n');
    const d1 = validateHdlSource(missingParamCommaHeader);
    expect(d1.some((d) => d.severity === 'error' && d.line === 2 && d.help?.includes(','))).toBe(
      true,
    );

    const missingParamCommaBody = [
      'module m (input logic a, output logic y);', // 1
      '  localparam A = 1', // 2 (missing comma!)
      '             B = 2;', // 3
      '  assign y = a;', // 4
      'endmodule', // 5
    ].join('\n');
    const d2 = validateHdlSource(missingParamCommaBody);
    expect(d2.some((d) => d.severity === 'error' && d.line === 2 && d.help?.includes(','))).toBe(
      true,
    );

    const missingPortComma = [
      'module m (', // 1
      '  input logic a', // 2 (missing comma!)
      '  output logic y', // 3
      ');', // 4
      '  assign y = a;', // 5
      'endmodule', // 6
    ].join('\n');
    const d3 = validateHdlSource(missingPortComma);
    expect(d3.some((d) => d.severity === 'error' && d.line === 2 && d.help?.includes(','))).toBe(
      true,
    );
  });

  it('rejects malformed/incomplete literals and empty or incomplete RHS in always blocks', () => {
    const incompleteBin = [
      'module m (input logic clk, output logic q);',
      '  always_ff @(posedge clk) begin',
      "    q <= 1'b;",
      '  end',
      'endmodule',
    ].join('\n');
    expect(
      validateHdlSource(incompleteBin).some((d) => d.severity === 'error' && d.line === 3),
    ).toBe(true);

    const bareApostrophe = [
      'module m (input logic a, output logic y);',
      "  assign y = ' ;",
      'endmodule',
    ].join('\n');
    expect(
      validateHdlSource(bareApostrophe).some((d) => d.severity === 'error' && d.line === 2),
    ).toBe(true);

    const incompleteBase = [
      'module m (input logic a, output logic [3:0] y);',
      "  assign y = 4';",
      'endmodule',
    ].join('\n');
    expect(
      validateHdlSource(incompleteBase).some((d) => d.severity === 'error' && d.line === 2),
    ).toBe(true);

    const invalidBaseLetter = [
      'module m (input logic a, output logic [3:0] y);',
      "  assign y = 4'z10;",
      'endmodule',
    ].join('\n');
    expect(
      validateHdlSource(invalidBaseLetter).some((d) => d.severity === 'error' && d.line === 2),
    ).toBe(true);

    const emptyNonBlockingRhs = [
      'module m (input logic clk, output logic q);',
      '  always_ff @(posedge clk) begin',
      '    q <= ;',
      '  end',
      'endmodule',
    ].join('\n');
    expect(
      validateHdlSource(emptyNonBlockingRhs).some((d) => d.severity === 'error' && d.line === 3),
    ).toBe(true);

    const emptyBlockingRhs = [
      'module m (input logic a, output logic y);',
      '  always_comb begin',
      '    y = ;',
      '  end',
      'endmodule',
    ].join('\n');
    expect(
      validateHdlSource(emptyBlockingRhs).some((d) => d.severity === 'error' && d.line === 3),
    ).toBe(true);

    const danglingOpInAlways = [
      'module m (input logic a, output logic y);',
      '  always_comb begin',
      '    y = a & ;',
      '  end',
      'endmodule',
    ].join('\n');
    expect(
      validateHdlSource(danglingOpInAlways).some((d) => d.severity === 'error' && d.line === 3),
    ).toBe(true);

    // Valid SystemVerilog apostrophe constructs must remain error-free
    const validSvApostrophes = [
      'module m (input logic clk, input logic [7:0] a, output logic [7:0] q, output logic [7:0] y);',
      "  localparam logic [7:0] LUT [0:1] = '{8'h01, 8'h02};",
      '  always_ff @(posedge clk) begin',
      "    q <= '0;",
      '  end',
      '  always_comb begin',
      "    y = 8'(a + 8'd1);",
      '  end',
      'endmodule',
    ].join('\n');
    expect(validateHdlSource(validSvApostrophes).filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('rejects undeclared signal references everywhere as blocking errors (E0107)', () => {
    const cases: Array<{ name: string; src: string; line: number; ident: string }> = [
      {
        name: 'assign LHS',
        src: ['module m (input logic a);', '  assign ghost_y = a;', 'endmodule'].join('\n'),
        line: 2,
        ident: 'ghost_y',
      },
      {
        name: 'always_comb RHS',
        src: [
          'module m (input logic a, output logic y);',
          '  always_comb begin',
          '    y = ghost_a;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
        ident: 'ghost_a',
      },
      {
        name: 'always_ff LHS',
        src: [
          'module m (input logic clk, input logic d);',
          '  always_ff @(posedge clk) begin',
          '    ghost_q <= d;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
        ident: 'ghost_q',
      },
      {
        name: 'always_ff sensitivity clock',
        src: [
          'module m (input logic d, output logic q);',
          '  always_ff @(posedge ghost_clk) begin',
          '    q <= d;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 2,
        ident: 'ghost_clk',
      },
      {
        name: 'if condition',
        src: [
          'module m (input logic a, output logic y);',
          '  always_comb begin',
          '    if (ghost_en) y = a;',
          "    else y = 1'b0;",
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
        ident: 'ghost_en',
      },
      {
        name: 'case selector',
        src: [
          'module m (input logic a, output logic y);',
          '  always_comb begin',
          '    case (ghost_sel)',
          '      default: y = a;',
          '    endcase',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
        ident: 'ghost_sel',
      },
      {
        name: 'wire declaration initializer',
        src: [
          'module m (input logic a, output logic y);',
          '  wire w = ghost_x;',
          '  assign y = w;',
          'endmodule',
        ].join('\n'),
        line: 2,
        ident: 'ghost_x',
      },
      {
        name: 'localparam RHS',
        src: [
          'module m (input logic a, output logic y);',
          '  localparam int P = GHOST_P + 1;',
          '  assign y = a;',
          'endmodule',
        ].join('\n'),
        line: 2,
        ident: 'GHOST_P',
      },
      {
        name: 'instantiation named port connection',
        src: [
          'module sub (input logic a, output logic y); assign y = a; endmodule',
          'module m (input logic in_a, output logic out_y);',
          '  sub u1 (.a(ghost_in), .y(out_y));',
          'endmodule',
        ].join('\n'),
        line: 3,
        ident: 'ghost_in',
      },
      {
        name: 'instantiation positional port connection',
        src: [
          'module sub (input logic a, output logic y); assign y = a; endmodule',
          'module m (input logic in_a, output logic out_y);',
          '  sub u1 (ghost_in, out_y);',
          'endmodule',
        ].join('\n'),
        line: 3,
        ident: 'ghost_in',
      },
    ];

    for (const c of cases) {
      const diags = validateHdlSource(c.src);
      expect(
        diags.some(
          (d) =>
            d.severity === 'error' &&
            d.code === 'E0107' &&
            d.line === c.line &&
            d.message.includes(c.ident),
        ),
        `Expected E0107 error for ${c.name}, got: ${JSON.stringify(diags)}`,
      ).toBe(true);
    }
  });

  it('rejects general syntax mistakes that were previously skipped silently', () => {
    const badCases: Array<{ name: string; src: string; line: number }> = [
      {
        name: 'bare identifier statement in always_comb',
        src: [
          'module m (input logic a, output logic y);',
          '  always_comb begin',
          '    foo;',
          '    y = a;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
      },
      {
        name: 'empty if condition',
        src: [
          'module m (input logic a, output logic y);',
          '  always_comb begin',
          '    if () y = a;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
      },
      {
        name: 'if without parentheses',
        src: [
          'module m (input logic a, output logic y);',
          '  always_comb begin',
          '    if a y = a;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
      },
      {
        name: 'assignment = inside if condition',
        src: [
          'module m (input logic a, input logic b, output logic y);',
          '  always_comb begin',
          '    if (a = b) y = a;',
          "    else y = 1'b0;",
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
      },
      {
        name: 'typo in always_ff sensitivity keyword (posdge)',
        src: [
          'module m (input logic clk, input logic d, output logic q);',
          '  always_ff @(posdge clk) begin',
          '    q <= d;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'empty always_ff sensitivity list @()',
        src: [
          'module m (input logic d, output logic q);',
          '  always_ff @() begin',
          '    q <= d;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'invalid LHS literal in always_comb',
        src: [
          'module m (input logic a, output logic y);',
          '  always_comb begin',
          "    1'b0 = a;",
          '    y = a;',
          '  end',
          'endmodule',
        ].join('\n'),
        line: 3,
      },
      {
        name: 'invalid LHS expression in assign',
        src: [
          'module m (input logic a, input logic b, output logic y);',
          '  assign a + b = y;',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'adjacent operands missing operator',
        src: [
          'module m (input logic a, input logic b, output logic y);',
          '  assign y = a b;',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'trailing unary operator ~',
        src: ['module m (input logic a, output logic y);', '  assign y = ~;', 'endmodule'].join(
          '\n',
        ),
        line: 2,
      },
      {
        name: 'trailing comma in concatenation',
        src: [
          'module m (input logic a, output logic [1:0] y);',
          '  assign y = {a, };',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'empty parentheses in expression',
        src: ['module m (input logic a, output logic y);', '  assign y = ();', 'endmodule'].join(
          '\n',
        ),
        line: 2,
      },
      {
        name: 'missing comma in variable declaration',
        src: [
          'module m (input logic a, output logic y);',
          '  logic x z;',
          '  assign y = a;',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'empty variable declaration initializer',
        src: [
          'module m (input logic a, output logic y);',
          '  logic w = ;',
          '  assign y = a;',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'missing comma between instantiation named ports',
        src: [
          'module sub (input logic a, output logic y); assign y = a; endmodule',
          'module m (input logic a, output logic y);',
          '  sub u1 (.a(a) .y(y));',
          'endmodule',
        ].join('\n'),
        line: 3,
      },
      {
        name: 'incomplete bit range [7:]',
        src: [
          'module m (input logic a, output logic y);',
          '  logic [7:] bus;',
          '  assign y = a;',
          'endmodule',
        ].join('\n'),
        line: 2,
      },
      {
        name: 'trailing comma in module port list',
        src: [
          'module m (',
          '  input logic a,',
          '  output logic y,',
          ');',
          '  assign y = a;',
          'endmodule',
        ].join('\n'),
        line: 3,
      },
    ];

    for (const c of badCases) {
      const diags = validateHdlSource(c.src);
      expect(
        diags.some((d) => d.severity === 'error' && d.line === c.line),
        `Expected syntax error on line ${c.line} for "${c.name}", got: ${JSON.stringify(diags)}`,
      ).toBe(true);
    }
  });
});
