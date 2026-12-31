import sys
P=sys.argv[1]
src=open(P).read()
orig=src

def rep(old,new,n_expected):
    c=src.count(old)
    assert c==n_expected, "anchor count %d != %d for: %r"%(c,n_expected,old[:60])
    return src.replace(old,new)

# 1) includes + dev-fee defines
src=rep("#include <stdint.h>\n",
  "#include <stdint.h>\n#include <string.h>\n\n"
  "/* XBTC solo dev fee. Applied only on the no-pool (solo) path, and only when the\n"
  "   dev address differs from the pool address -- so on this very node (pool addr ==\n"
  "   dev addr) it is a strict no-op and the coinbase is byte-identical to upstream. */\n"
  '#define XBTC_DEV_FEE_ADDRESS "14h51F7jnqctcUv3H6EHr4zEie9AEaUHyJ"\n'
  "#define XBTC_DEV_FEE_BPS 50  /* 0.5% */\n", 1)

# 2) local declarations (both coinbase builders have `int target_pot_index;`)
DECLS=("\tint target_pot_index;\n"
       "\tuint64_t xbtc_fee_value = 0;\n"
       "\tint xbtc_fee_script_len = 0;\n"
       "\tunsigned char xbtc_fee_script[64];\n"
       "\tbool xbtc_fee_active = false;\n")
src=rep("\tint target_pot_index;\n", DECLS, 2)

# 3) fee computation, right after the no-pool branch sets is_datum_job=false (both builders)
FEECOMP=("\t\ts->is_datum_job = false;\n"
  "\t\txbtc_fee_script_len = addr_2_output_script(XBTC_DEV_FEE_ADDRESS, &xbtc_fee_script[0], 64);\n"
  "\t\tif (XBTC_DEV_FEE_BPS > 0 && xbtc_fee_script_len > 0) {\n"
  "\t\t\tuint64_t xbtc_fv = (s->coinbase_value * (uint64_t)XBTC_DEV_FEE_BPS) / 10000ULL;\n"
  "\t\t\tif (xbtc_fv >= 546 && xbtc_fv < s->coinbase_value &&\n"
  "\t\t\t    !(xbtc_fee_script_len == s->pool_addr_script_len &&\n"
  "\t\t\t      memcmp(xbtc_fee_script, s->pool_addr_script, xbtc_fee_script_len) == 0)) {\n"
  "\t\t\t\txbtc_fee_value = xbtc_fv;  /* only subtract from payout when we actually add the fee output */\n"
  "\t\t\t\txbtc_fee_active = true;\n"
  "\t\t\t}\n"
  "\t\t}\n")
src=rep("\t\ts->is_datum_job = false;\n", FEECOMP, 2)

# 4) output-count bumps (+1 when fee active): en-in-coinbase (2->3) and OP_RETURN (3->4)
src=rep("append_bitcoin_varint_hex(2, &s->coinbase[0].coinb2[cb2idx[0]]); // us and witness commit",
        "append_bitcoin_varint_hex(xbtc_fee_active?3:2, &s->coinbase[0].coinb2[cb2idx[0]]); // us and witness commit (+dev fee)", 2)
src=rep("append_bitcoin_varint_hex(3, &s->coinbase[0].coinb1[cb1idx[0]]); // extranonce, us, and witness commit",
        "append_bitcoin_varint_hex(xbtc_fee_active?4:3, &s->coinbase[0].coinb1[cb1idx[0]]); // extranonce, us, and witness commit (+dev fee)", 2)

# 5) reduce the pool payout value by the fee
src=rep("__builtin_bswap64(s->coinbase_value)); // TODO: Profile a faster way to do this",
        "__builtin_bswap64(s->coinbase_value - xbtc_fee_value)); // TODO: Profile a faster way to do this", 2)

# 6) emit the fee output AFTER k is captured (both solo builders have a distinct k-capture)
FEEOUT=("\tif (xbtc_fee_active) {\n"
  "\t\t// XBTC dev fee output\n"
  '\t\tcb2idx[0] += sprintf(&s->coinbase[0].coinb2[cb2idx[0]], "%016llx", (unsigned long long)__builtin_bswap64(xbtc_fee_value));\n'
  "\t\tcb2idx[0] += append_bitcoin_varint_hex(xbtc_fee_script_len, &s->coinbase[0].coinb2[cb2idx[0]]);\n"
  "\t\tfor (i=0;i<xbtc_fee_script_len;i++) {\n"
  "\t\t\tuchar_to_hex(&s->coinbase[0].coinb2[cb2idx[0]], xbtc_fee_script[i]);\n"
  "\t\t\tcb2idx[0]+=2;\n"
  "\t\t}\n"
  "\t}\n")
KCAP_BASE="\tif (new_block) {\n\t\tk = cb2idx[0];\n\t}\n"
KCAP_MAIN="\tif (empty_only) {\n\t\tk = cb2idx[0];\n\t}\n"
src=rep(KCAP_BASE, KCAP_BASE+FEEOUT, 1)
src=rep(KCAP_MAIN, KCAP_MAIN+FEEOUT, 1)

assert src!=orig
open(P,"w").write(src)
print("PATCH OK; +%d bytes"%(len(src)-len(orig)))
