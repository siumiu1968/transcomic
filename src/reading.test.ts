import test from 'node:test'
import assert from 'node:assert/strict'
import { readingWindow } from './reading.ts'

const portrait={width:900,height:1350}
const wide={width:1600,height:900}
const strip={width:500,height:3000}
test('double reader preserves cover, landscape art, strips, and final page',()=>{
  const pages=[portrait,portrait,portrait,wide,portrait,strip,portrait,portrait,portrait]
  assert.deepEqual(pages.map((_,i)=>readingWindow(pages,i,true).first),[0,1,1,3,4,5,6,6,8])
  assert.deepEqual(readingWindow(pages,2,true),{previous:0,first:1,after:3})
  assert.deepEqual(readingWindow(pages,3,true),{previous:1,first:3,after:4})
  assert.deepEqual(readingWindow(pages,2,false),{previous:1,first:2,after:3})
})
test('any starting page can turn forward and backward without gaps or duplicate pages',()=>{
  for(let count=1;count<=100;count++){
    const pages=Array.from({length:count},(_,i)=>i%7===5?wide:portrait)
    for(const double of [false,true]){
      const all:number[]=[]
      for(let i=0;i<count;){
        const {first,after,previous}=readingWindow(pages,i,double)
        assert.equal(first,i)
        if(first)assert.equal(readingWindow(pages,previous,double).after,i)
        for(let j=first;j<after;j++){
          assert.equal(readingWindow(pages,j,double).first,first)
          all.push(j)
        }
        assert.ok(after>i)
        i=after
      }
      assert.deepEqual(all,pages.map((_,n)=>n))
    }
  }
})
