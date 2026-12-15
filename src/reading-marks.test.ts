/// <reference types="node" />
import assert from 'node:assert/strict'
import test from 'node:test'
import { withLegacyMarks } from './api'
const book={hid:'example',title:'Example',poster_url:''}
const legacy={example:{hid:'example',id:87,number:12,at:1000}}

test('old Translate progress opens the right chapter without inventing a page count', () => {
  const imported = withLegacyMarks([],[book],legacy)
  assert.deepEqual(imported,[{hid:'example',title:'Example',id:87,number:12,time:1000,page:1,total:0,cover:''}])
  assert.deepEqual(withLegacyMarks([],[],legacy),[])
  assert.deepEqual(withLegacyMarks([],[book],{example:{...legacy.example,hid:'different'}}),[])
  assert.deepEqual(withLegacyMarks([],[book],{example:{...legacy.example,id:'87'}}),[])
  const exact={...imported[0],page:3,total:9,id:101,time:1500}
  assert.deepEqual(withLegacyMarks([exact],[book],legacy),[exact])
})
