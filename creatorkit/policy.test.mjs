import test from 'node:test'
import assert from 'node:assert/strict'
import {decide} from './policy.mjs'
const base={authorized:true,action:'ai',tier:'PRO',paid:true,feature:true,key:'missing',managed:true,quote:5,balance:5}
for(const [label,change,expected] of [
 ['free manual',{tier:'FREE',paid:false,action:'ordinary'},'CHECK_PLAN_LIMITS'],
 ['unknown action',{action:null},'DENY'],
 ['wrong tenant',{authorized:false},'DENY'],
 ['free managed',{tier:'FREE'},'UPGRADE'],
 ['free BYOK',{tier:'FREE',key:'ready'},'UPGRADE'],
 ['expired job',{paid:false,key:'ready'},'UPGRADE'],
 ['unsupported tier',{tier:'UNKNOWN'},'UPGRADE'],
 ['feature disabled',{feature:false},'DENY'],
 ['paid customer key',{key:'ready',balance:0},'BYOK'],
 ['managed exact balance',{},'RESERVE'],
 ['insufficient',{balance:4},'TOP_UP'],
 ['no price',{quote:null},'DENY'],
 ['no budget',{balance:undefined},'DENY'],
 ['global managed cutoff',{managed:false},'DENY'],
 ['invalid key',{key:'failed-unbilled'},'ASK_OWNER'],
 ['explicit consent',{key:'failed-unbilled',consent:true},'RESERVE'],
 ['unknown charge',{key:'uncertain',consent:true},'RECONCILE'],
 ['unknown key state',{key:null},'DENY']
]) test(label,()=>assert.equal(decide({...base,...change}),expected))
