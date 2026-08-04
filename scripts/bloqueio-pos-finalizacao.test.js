"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const registrar = require("../src/services/mensagens.js");
const { normalizarHorasBloqueioPosFinalizacao } = registrar._internals;

class Query {
  constructor(db, tabela) { this.db=db; this.tabela=tabela; this.op=""; this.colunas=""; this.payload=null; }
  select(colunas){ this.op="select"; this.colunas=String(colunas||""); return this; }
  insert(payload){ this.op="insert"; this.payload=payload; return this; }
  update(payload){ this.op="update"; this.payload=payload; return this; }
  delete(){ this.op="delete"; return this; }
  eq(){ return this; } in(){ return this; } not(){ return this; } order(){ return this; } limit(){ return this; }
  single(){ return this; } maybeSingle(){ return this; }
  then(resolve,reject){ return Promise.resolve(this.resultado()).then(resolve,reject); }
  resultado(){
    if(this.op==="insert"){ this.db.inserts.push({tabela:this.tabela,payload:this.payload}); return {data:this.payload,error:null}; }
    if(this.op==="update"){ this.db.updates.push({tabela:this.tabela,payload:this.payload}); return {data:null,error:null}; }
    if(this.tabela==="atendimentos" && this.colunas.includes("bloqueado_ate")){
      return {data:{id:77,bloqueado_ate:new Date(Date.now()+24*60*60*1000).toISOString(),atendente_finalizou:"atendente@teste.com",fila:"Principal"},error:null};
    }
    if(this.tabela==="workspaces" && this.colunas.includes("bloqueio_pos_finalizacao_horas")){
      return {data:{bloqueio_pos_finalizacao_horas:0},error:null};
    }
    if(this.tabela==="conexoes") return {data:{modo:"ia"},error:null};
    if(this.tabela==="roleta_config") return {data:null,error:null};
    return {data:null,error:null};
  }
}
class Banco {
  constructor(){ this.inserts=[]; this.updates=[]; }
  from(tabela){ return new Query(this,tabela); }
}

async function main(){
  assert.strictEqual(normalizarHorasBloqueioPosFinalizacao(0),0);
  assert.strictEqual(normalizarHorasBloqueioPosFinalizacao("0"),0);
  assert.strictEqual(normalizarHorasBloqueioPosFinalizacao(12),12);
  assert.strictEqual(normalizarHorasBloqueioPosFinalizacao(null),24);
  assert.strictEqual(normalizarHorasBloqueioPosFinalizacao("invalido"),24);
  assert.strictEqual(normalizarHorasBloqueioPosFinalizacao(null,0),0);

  const db=new Banco();
  const ctx={
    sessoes:{124:{tipo:"waba"}},
    supabase:db,
    formatarNumero:(n)=>String(n),
    normalizarNumero:(n)=>String(n||"").replace(/\D/g,""),
  };
  registrar(ctx);
  const retorno=await ctx.salvarMensagem("workspace-zero",124,"Principal","556292658611","Oi, bom dia","cliente","Duda Dias");
  assert.notDeepStrictEqual(retorno,{bloqueado:true});
  assert.ok(db.updates.some((item)=>item.tabela==="atendimentos" && item.payload.bloqueado_contato===false && item.payload.bloqueado_ate===null && item.payload.atendente_finalizou===null),
    "deve limpar o bloqueio antigo quando o workspace estiver em zero");
  assert.ok(db.inserts.some((item)=>item.tabela==="atendimentos"),
    "a mensagem deve criar um novo atendimento após liberar o bloqueio antigo");

  const rota=fs.readFileSync(path.join(__dirname,"../src/routes/mensagens.js"),"utf8");
  assert.match(rota,/updatePatch = \{ status: "resolvido", bloqueado_contato: false, bloqueado_ate: null, atendente_finalizou: null \}/,
    "a finalização com bloqueio desligado precisa apagar todas as marcas antigas");
  console.log("BLOQUEIO_POS_FINALIZACAO_OK: zero libera o lead, limpa bloqueio antigo e nao cria novo bloqueio");
}
main().catch((error)=>{console.error("BLOQUEIO_POS_FINALIZACAO_ERRO:",error.stack||error);process.exit(1);});
