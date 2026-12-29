import test from 'node:test'
import assert from 'node:assert/strict'
import { browsePath, discoverFrom, parseShelf } from './catalog.js'
import { filterKey, formats, genres, menus, parseFilters, parseTerms, ratingsFor, readFilters, selectedTerms, sorts, validFilters, validTerm } from './filters.js'

test('all Browse menus send source IDs and sort directions, including filter-only browsing',()=>{
  assert.deepEqual([sorts,menus.content_rating,menus.types,genres,formats,menus.demos,menus.statuses].map(m=>Object.keys(m).length),[13,4,4,31,9,4,5])
  for(const sort of Object.keys(sorts)){
    const p=new URL(browsePath('海 & q=2',3,{sort,genres_in:'6,93172',statuses:'finished',types:'manhwa'}),'https://comix.ws').searchParams
    assert.equal(p.get('sort'),sort==='chapter_updated_at:desc'?null:sort)
    assert.equal(p.get('q'),'海 & q=2')
    assert.equal(p.get('page'),'3')
    assert.equal(p.get('genres_in'),'6,93172')
    assert.equal(p.get('statuses'),'finished')
    assert.equal(p.get('types'),'manhwa')
  }
  assert.equal(browsePath('',1,{authors:'240'}),'/browse?authors=240&page=1')
  assert.equal(browsePath('X',1,{}),'/browse?q=X&sort=relevance%3Adesc&page=1')
})

test('rating opt-in is explicit and scoped to the selected list',()=>{
  const rows=['safe','suggestive','erotica','pornographic','unknown'].map((contentRating,i)=>({hid:'xx'+i,title:'Test',contentRating}))
  const pick=(ratings?:string[])=>parseShelf(rows,ratings).map(x=>x.contentRating)
  assert.deepEqual(pick(),['safe','suggestive'])
  assert.deepEqual(pick(ratingsFor({content_rating:'erotica'})),['erotica'])
  assert.deepEqual(pick(rows.map(x=>x.contentRating)),Object.keys(menus.content_rating))
  const feed={'["manga","trending"]':{items:rows}}
  assert.deepEqual(discoverFrom(feed).trending.map(t=>t.contentRating),['safe','suggestive'])
  const expanded={content_rating:Object.keys(menus.content_rating).join(',')}
  assert.deepEqual(discoverFrom(feed,expanded).trending.map(t=>t.contentRating),Object.keys(menus.content_rating))
  assert.equal(new URL(browsePath('x',1,expanded),'https://comix.li').searchParams.get('content_rating'),expanded.content_rating)
  assert.deepEqual(pick(),['safe','suggestive'])
})

test('selection order, double clicks and defaults do not fragment the search cache',()=>{
  assert.equal(filterKey({content_rating:'suggestive,safe,safe',genres_mode:'and'}),'content_rating=safe%2Csuggestive')
  const filters={genres_in:'21,6,6',genres_ex:'93167',authors:'46,9',genres_mode:'or',min_chap:'002',demos:'3,1',year_from:'2020'}
  const canonical={genres_in:'6,21',genres_ex:'93167',authors:'9,46',genres_mode:'or',min_chap:'2',demos:'1,3',year_from:'2020'}
  assert.deepEqual(parseFilters(filters),canonical)
  assert.equal(filterKey(filters),filterKey(canonical))
  assert.deepEqual(readFilters(new URLSearchParams(filterKey(filters))),canonical)
  assert.notEqual(filterKey(filters),filterKey({...filters,genres_mode:'and'}))
  assert.notEqual(filterKey(filters),filterKey({...filters,genres_ex:''}))
})

test('invalid or conflicting criteria never reach the source',()=>{
  for(const input of [
    {sort:'constructor'},{sort:'new'},{genres_mode:'xor'},{content_rating:'unknown'},{types:'manga,novel'},
    {min_chap:'-1'},{min_chap:'11',max_chap:'9'},{year_from:'123'},{year_from:'2025',year_to:'2022'},
    {genres_in:'6,12',genres_ex:'12'},{artists:'1&a=2'},{authors:'1.2'},{authors:['1']},{statuses:'any'},
    {demos:'10'},{authors:Array.from({length:21},(_,i)=>i+1).join(',')},{genres_in:'1'.repeat(641)},
  ]){
    assert.throws(()=>parseFilters(input))
    assert.equal(validFilters(input),false)
  }
  assert.equal(validFilters({redirect:'https://example.org/'}),false)
  assert.deepEqual(readFilters(new URLSearchParams('content_rating=unknown&types=manga')),{})
})

test('suggestions resolve only dynamic names, with bounded display text and valid IDs',()=>{
  assert.deepEqual(selectedTerms({authors:'2,3',artists:'4',genres_in:'6,93172,94000',genres_ex:'7,99061'}),
    {author:['2','3'],artist:['4'],tag:['94000','99061']})
  assert.deepEqual(parseTerms([null,{id:0,label:'A'},{id:'1',label:'  '},{id:999,label:' Foo '},{id:9,label:1}]),[{id:'999',label:'Foo'}])
  assert.throws(()=>parseTerms({items:[]}))
  assert.equal(validTerm('旅'),true)
  for(const input of ['',' '.repeat(5),'foo\nbar','x'.repeat(81),[]])assert.equal(validTerm(input),false)
})
