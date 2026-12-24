// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
#include "nearby_compact.h"
#include "nearby_tokens.h"
#include "cps/cps_lz4.h"
#include <string.h>
#define STRIDE 27u
#define PACKED 12u
#define HEADER 76u
#define NO_BLOCK UINT32_MAX
static uint16_t u16(const uint8_t *p){return (uint16_t)(p[0]|(uint16_t)p[1]<<8);}
static uint32_t u24(const uint8_t *p){return (uint32_t)p[0]|(uint32_t)p[1]<<8|(uint32_t)p[2]<<16;}
static int32_t s24(const uint8_t *p){uint32_t x=u24(p);return (int32_t)(x&0x800000u?x|0xff000000u:x);}
static uint32_t u32(const uint8_t *p){return u24(p)|(uint32_t)p[3]<<24;}
static void p24(uint8_t *p,uint32_t v){p[0]=(uint8_t)v;p[1]=(uint8_t)(v>>8);p[2]=(uint8_t)(v>>16);}
static void p16(uint8_t *p,uint16_t v){p[0]=(uint8_t)v;p[1]=(uint8_t)(v>>8);}
static bool get(nearby_compact_t *c,uint32_t off,void *p,uint32_t n){return off<=c->bytes&&n<=c->bytes-off&&c->read(c->context,off,p,n);}
static bool get32(nearby_compact_t *c,uint32_t off,uint32_t *v){uint8_t p[4];if(!get(c,off,p,4))return false;*v=u32(p);return true;}
static bool table(nearby_compact_t *c,uint32_t at,uint32_t n,uint32_t *last){uint32_t p=0,v;for(uint32_t i=0;i<=n;i++){if(!get32(c,at+i*4,&v)||v>c->bytes||(!i&&v)||(i&&v<=p))return false;p=v;}*last=p;return true;}
bool nearby_compact_open(nearby_compact_t *c,nearby_compact_io_t read,void *ctx,uint32_t bytes,uint16_t expected_count)
{
 uint8_t h[HEADER];c->read=read;c->context=ctx;c->bytes=bytes;c->loaded=NO_BLOCK;c->scope=NO_BLOCK;c->scan_group=NO_BLOCK;c->scan_flags_group=NO_BLOCK;
 if(!read||!get(c,0,h,sizeof h)||memcmp(h,"NDA2",4)||u16(h+4)!=1)return false;
 c->count=u16(h+6);c->raw_bytes=u32(h+8);c->crc=u32(h+12);c->nfreq=u32(h+16);c->noff=u32(h+20);c->ntx=u32(h+24);c->ntg=u32(h+28);
 uint32_t rbytes=u32(h+32);c->tail_len=u32(h+36);c->ntone=u32(h+40);c->group=u32(h+44);uint32_t dbytes=u32(h+48),coordbytes=u32(h+52),abytes=u32(h+56);
 c->bs=u32(h+60);c->nb=u32(h+64);c->nt=u32(h+68);c->nwords=u32(h+72);
 if(!c->count||c->count!=expected_count||c->count>19114u||c->nfreq==0||c->nfreq>65535||!c->noff||c->noff>31||!c->ntone||c->ntone>255||c->ntx>c->count||c->ntg>c->count||!c->group||c->group>c->count+512u||c->group>512u||rbytes!=c->count*PACKED||dbytes!=12u*((c->count+c->group-1)/c->group)||coordbytes<c->count||coordbytes>6u*c->count||abytes!=(c->count+3)/4||!c->tail_len||c->tail_len>0x1000000u||c->raw_bytes!=c->count*STRIDE+c->tail_len||(c->bs!=4096&&c->bs!=8192)||!c->nwords||c->nwords>NEARBY_COMPACT_WORDS)return false;
 c->descs=c->nfreq*3+c->noff*4+c->ntone*2;c->coords=c->descs+dbytes;c->access=c->coords+coordbytes;c->records=c->access+abytes;c->txex=c->records+rbytes;c->tgex=c->txex+c->ntx*5;c->struct_len=c->tgex+c->ntg*5;
 if(c->nb!=(c->struct_len+c->bs-1)/c->bs||c->nt!=(c->tail_len+c->bs-1)/c->bs)return false;
 uint32_t ta=HEADER+4*(c->nb+1),la=ta+4*(c->nt+1),wa=la+2*c->nt,slen,tlen;
 if(wa>bytes||!table(c,HEADER,c->nb,&slen)||!table(c,ta,c->nt,&tlen))return false;
 c->words_at=wa;uint32_t p=wa;
 for(uint32_t i=0;i<c->nwords;i++){uint8_t n;if(p-wa>65535||!get(c,p,&n,1)||!n||n<(i<127?1:i<382?2:i<637?3:4)||n>bytes-p-1)return false;c->word_offsets[i]=(uint16_t)(p-wa);p+=1+n;}
 if(p>bytes||slen>bytes-p||tlen!=bytes-p-slen)return false;
 c->struct_at=p;c->text_at=p+slen;
 for(uint32_t i=0;i<c->nt;i++){uint8_t b[2];uint32_t raw=c->tail_len-i*c->bs;if(raw>c->bs)raw=c->bs;if(!get(c,la+2*i,b,2)||!u16(b)||u16(b)>raw)return false;}
 return true;
}
static bool word(void *ctx,uint32_t index,uint8_t *out,uint32_t cap,uint32_t *written){nearby_compact_t *c=ctx;uint8_t n;if(index>=c->nwords||!get(c,c->words_at+c->word_offsets[index],&n,1)||n>cap||!get(c,c->words_at+c->word_offsets[index]+1,out,n))return false;*written=n;return true;}
static bool load(nearby_compact_t *c,bool text,uint32_t block)
{
 uint32_t scope=text?1u:0u;if(c->scope==scope&&c->loaded==block)return true;c->loaded=NO_BLOCK;c->scope=NO_BLOCK;
 uint32_t n=text?c->nt:c->nb,at=text?HEADER+4*(c->nb+1):HEADER,base=text?c->text_at:c->struct_at,endbase=text?c->bytes:c->text_at;
 if(block>=n)return false;
 uint32_t a,b;if(!get32(c,at+block*4,&a)||!get32(c,at+(block+1)*4,&b)||b<=a||b>endbase-base)return false;
 uint32_t raw=(text?c->tail_len:c->struct_len)-block*c->bs;if(raw>c->bs)raw=c->bs;uint32_t encoded=raw;
 if(text){uint8_t p[2];if(!get(c,at+4*(c->nt+1)+2*block,p,2))return false;encoded=u16(p);if(!encoded||encoded>raw)return false;}
 cps_lz4_dec_t d;cps_lz4_dec_init(&d,c->cache,encoded);uint8_t in[128];
 while(a<b){uint32_t k=b-a;if(k>sizeof in)k=sizeof in;if(!get(c,base+a,in,k)||!cps_lz4_dec_feed(&d,in,k))return false;a+=k;}
 if(!cps_lz4_dec_done(&d)||(text&&!nearby_tokens_expand(c->cache,raw,encoded,word,c)))return false;
 c->scope=scope;c->loaded=block;return true;
}
static bool logical(nearby_compact_t *c,bool text,uint32_t off,void *out,uint32_t n)
{
 uint32_t size=text?c->tail_len:c->struct_len;if(off>size||n>size-off)return false;uint8_t *p=out;
 while(n){uint32_t blk=off/c->bs,pos=off%c->bs,k=c->bs-pos;if(k>n)k=n;if(!load(c,text,blk))return false;memcpy(p,c->cache+pos,k);off+=k;p+=k;n-=k;}
 return true;
}
bool nearby_compact_text(nearby_compact_t *c,uint32_t offset,void *out,uint32_t len){uint32_t base=c->count*STRIDE;return offset>=base&&logical(c,true,offset-base,out,len);}
bool nearby_compact_access(nearby_compact_t *c,uint16_t index,uint8_t *access){uint8_t b;if(index>=c->count||!logical(c,false,c->access+index/4,&b,1))return false;*access=(b>>((index%4)*2))&3;return *access!=3;}
// Read both sparse tables once per batch (binary-search the first relevant row, then walk sequentially).
static bool exceptions(nearby_compact_t *c,uint32_t at,uint32_t n,uint16_t first,uint16_t count,uint8_t *out,uint8_t field,uint8_t *seen)
{
 uint32_t lo=0,hi=n;uint8_t b[5];while(lo<hi){uint32_t mid=lo+(hi-lo)/2;if(!logical(c,false,at+mid*5,b,5)||u16(b)>=c->count)return false;if(u16(b)<first)lo=mid+1;else hi=mid;}
 for(uint32_t i=lo;i<n;i++){if(!logical(c,false,at+i*5,b,5))return false;uint16_t index=u16(b);if(index<first||index>=c->count)return false;if(index>=first+count)break;uint32_t j=index-first;if(seen[j])return false;seen[j]=1;memcpy(out+j*STRIDE+field,b+2,3);}
 return true;
}
static bool records_batch(nearby_compact_t *c,uint16_t first,uint16_t count,uint8_t *out)
{
 uint8_t packed[NEARBY_COMPACT_BATCH*PACKED],tokens[NEARBY_COMPACT_BATCH],txseen[NEARBY_COMPACT_BATCH]={0},tgseen[NEARBY_COMPACT_BATCH]={0};
 if(!logical(c,false,c->records+first*PACKED,packed,count*PACKED))return false;
 memset(out,0,(uint32_t)count*STRIDE);
 uint32_t last=UINT32_MAX;uint8_t desc[12];int32_t la0=0,lo0=0;uint32_t lb=0,ob=0,width=0,start=0;
 for(uint32_t j=0;j<count;j++){
  uint32_t index=first+j,g=index/c->group;uint8_t *r=out+j*STRIDE;
  if(g!=last){if(!logical(c,false,c->descs+g*12,desc,12))return false;la0=s24(desc);lo0=s24(desc+3);lb=desc[6];ob=desc[7];start=u24(desc+8);width=desc[11];if(width<1||width>6||lb>24||ob>24||lb+ob+5>width*8||width!=(lb+ob+12)/8)return false;last=g;}
  uint32_t pos=start+(index%c->group)*width;uint8_t xy[6];if(pos>c->access-c->coords||width>c->access-c->coords-pos||!logical(c,false,c->coords+pos,xy,width))return false;
  uint64_t bits=0;for(uint32_t k=0;k<width;k++)bits|=(uint64_t)xy[k]<<(8*k);
  int64_t lat=(int64_t)la0+(int64_t)(bits&((UINT64_C(1)<<lb)-1)),lon=(int64_t)lo0+(int64_t)((bits>>lb)&((UINT64_C(1)<<ob)-1));uint64_t token=bits>>(lb+ob);
  if(lat< -900000||lat>900000||lon< -1800000||lon>1800000||token>31)return false;
  p24(r,(uint32_t)lat);p24(r+3,(uint32_t)lon);tokens[j]=(uint8_t)token;memcpy(r+19,packed+j*PACKED+4,8);
 }
 if(!exceptions(c,c->txex,c->ntx,first,count,out,9,txseen)||!exceptions(c,c->tgex,c->ntg,first,count,out,12,tgseen))return false;
 for(uint32_t j=0;j<count;j++){
  uint8_t *r=out+j*STRIDE,*p=packed+j*PACKED,b[4];uint16_t fr=u16(p);if(fr>=c->nfreq||p[2]>=c->ntone||p[3]>=c->ntone||!logical(c,false,fr*3,r+6,3))return false;
  if(!logical(c,false,c->nfreq*3+c->noff*4+2*p[2],b,2))return false;
  p16(r+15,u16(b));
  if(!logical(c,false,c->nfreq*3+c->noff*4+2*p[3],b,2))return false;
  p16(r+17,u16(b));
  if(tokens[j]==31){if(!txseen[j])return false;}else{if(txseen[j]||tokens[j]>=c->noff||!logical(c,false,c->nfreq*3+tokens[j]*4,b,4))return false;int64_t freq=(r[19]&32?400000000:136000000)+(int64_t)5*u24(r+6)+(int32_t)u32(b)-(r[19]&64?400000000:136000000);if(freq<0||freq%5||freq/5>0xffffff)return false;p24(r+9,(uint32_t)(freq/5));}
  uint32_t name=u24(r+21),note=u24(r+24),base=c->count*STRIDE;if(name<base||name>=c->raw_bytes||(note&&(note<base||note>=c->raw_bytes)))return false;
 }
 return true;
}
bool nearby_compact_records(nearby_compact_t *c,uint16_t first,uint16_t count,uint8_t *out){if(!count||first>=c->count||count>c->count-first)return false;while(count){uint16_t n=count>NEARBY_COMPACT_BATCH?NEARBY_COMPACT_BATCH:count;if(!records_batch(c,first,n,out))return false;first+=n;count-=n;out+=(uint32_t)n*STRIDE;}return true;}

bool nearby_compact_scan(nearby_compact_t *c, uint16_t first, uint16_t count, bool flags, nearby_scan_t *out)
{
 if(!out||!count||count>NEARBY_COMPACT_BATCH||first>=c->count||count>c->count-first)return false;
 uint8_t packed[NEARBY_COMPACT_BATCH*PACKED];
 for(uint32_t j=0;j<count;j++){
  uint32_t index=first+j,g=index/c->group;
  if(flags&&c->scan_flags_group!=g){
   uint32_t start=g*c->group,n=c->count-start;
   if(n>c->group)n=c->group;
   c->scan_flags_group=NO_BLOCK;
   for(uint32_t at=0;at<n;){
    uint32_t take=n-at;if(take>NEARBY_COMPACT_BATCH)take=NEARBY_COMPACT_BATCH;
    if(!logical(c,false,c->records+(start+at)*PACKED,packed,take*PACKED))return false;
    for(uint32_t k=0;k<take;k++)c->scan_flags[at+k]=packed[k*PACKED+4];
    at+=take;
   }
   c->scan_flags_group=g;
  }
  if(c->scan_group!=g){
   if(!logical(c,false,c->descs+g*12,c->scan_desc,12))return false;
   c->scan_group=g;
  }
  const uint8_t *desc=c->scan_desc;
  uint32_t lb=desc[6],ob=desc[7],start=u24(desc+8),width=desc[11];
  if(width<1||width>6||lb>24||ob>24||lb+ob+5>width*8||width!=(lb+ob+12)/8)return false;
  uint32_t pos=start+(index%c->group)*width;uint8_t xy[6];
  if(pos>c->access-c->coords||width>c->access-c->coords-pos||!logical(c,false,c->coords+pos,xy,width))return false;
  uint64_t bits=0;for(uint32_t k=0;k<width;k++)bits|=(uint64_t)xy[k]<<(8*k);
  int64_t lat=(int64_t)s24(desc)+(int64_t)(bits&((UINT64_C(1)<<lb)-1));
  int64_t lon=(int64_t)s24(desc+3)+(int64_t)((bits>>lb)&((UINT64_C(1)<<ob)-1));
  if(lat < -900000||lat > 900000||lon < -1800000||lon > 1800000)return false;
  out[j].lat=(int32_t)lat*1000;out[j].lon=(int32_t)lon*1000;
  uint8_t f=flags?c->scan_flags[index%c->group]:0;
  out[j].mode=flags?(f&NEARBY_MODE_MASK):0;
  out[j].uhf=flags&&((f&32u)!=0);
  out[j].valid=!flags||out[j].mode==NEARBY_FM||out[j].mode==NEARBY_DMR||out[j].mode==NEARBY_P25||out[j].mode==NEARBY_NXDN||out[j].mode==NEARBY_YSF;
 }
 return true;
}

bool nearby_compact_label(nearby_compact_t *c, uint16_t index, uint32_t *name_offset, uint8_t *mode)
{
 uint8_t p[5];
 if(!name_offset||!mode||index>=c->count||!logical(c,false,c->records+(uint32_t)index*PACKED+4,p,sizeof p))return false;
 uint32_t name=u24(p+2),base=c->count*STRIDE;
 uint8_t m=p[0]&NEARBY_MODE_MASK;
 if(name<base||name>=c->raw_bytes||(m!=NEARBY_FM&&m!=NEARBY_DMR&&m!=NEARBY_P25&&m!=NEARBY_NXDN&&m!=NEARBY_YSF))return false;
 *name_offset=name;*mode=m;
 return true;
}
