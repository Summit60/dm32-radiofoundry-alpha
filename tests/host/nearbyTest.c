// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
#include "nearby/nearby.h"
#include "storage/storage.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>

#define BASE 0x1000u
#define END (BASE+2*NEARBY_BANK_BYTES)
static uint8_t mem[END+4096];
static bool read_mock(uint32_t a, void *p, uint32_t n) { if(a>sizeof mem||n>sizeof mem-a)return false;memcpy(p,mem+a,n);return true; }
static bool write_mock(uint32_t a, const void *p, uint32_t n) { if(a<BASE||a>END||n>END-a)return false;const uint8_t *b=p;for(uint32_t i=0;i<n;i++){if((mem[a+i]&b[i])!=b[i])return false;mem[a+i]&=b[i];}return true; }
static bool erase_mock(uint32_t a) { if(a<BASE||a>=END||a%4096)return false;memset(mem+a,255,4096);return true; }
static const hal_flash_map_t map={.nearby_addr=BASE,.nearby_size=2*NEARBY_BANK_BYTES};
static hal_flash_t flash={.size=sizeof mem,.erase_size=4096,.read=read_mock,.write=write_mock,.erase=erase_mock,.map=&map};
static const band_t bands[]={{.lo_hz=136000000,.hi_hz=174000000,.tx=true},{.lo_hz=400000000,.hi_hz=480000000,.tx=true}};
const board_t board={.flash=&flash,.bands=bands,.band_count=2};
void hal_delay_ms(uint32_t ms){(void)ms;}
void storage_lock(void){}
void storage_unlock(void){}
bool storage_ready(void){return true;}
const hal_flash_map_t *storage_map(void){return &map;}
uint32_t storage_crc32(uint32_t c,const void *p,uint32_t n){const uint8_t *s=p;c=~c;while(n--){c^=*s++;for(int i=0;i<8;i++)c=(c>>1)^(0xedb88320u&(0u-(c&1u)));}return ~c;}
static void send_payload(const uint8_t *p,uint32_t n){for(uint32_t o=0;o<n;){uint32_t k=n-o;if(k>59)k=59;if(k>4096-o%4096)k=4096-o%4096;assert(nearby_chunk(o,p+o,k));o+=k;}}
int main(int argc,char **argv){
  assert(argc==3);FILE *f=fopen(argv[1],"rb");assert(f);
  uint8_t h[16];assert(fread(h,1,16,f)==16);uint16_t count=h[6]|h[7]<<8;uint32_t n,crc;memcpy(&n,h+8,4);memcpy(&crc,h+12,4);
  uint8_t *data=malloc(n);assert(data&&fread(data,1,n,f)==n);fclose(f);assert(storage_crc32(0,data,n)==crc);
  memset(mem,255,sizeof mem);memset(mem,0x5a,BASE);memset(mem+END,0xa5,4096);
  nearby_db_t db;assert(!nearby_db(&db));
  mem[END-1]=0x11;assert(!nearby_begin(count,n,crc));assert(mem[END-1]==0x11);mem[END-1]=255;
  assert(nearby_begin(count,n,crc));assert(!nearby_commit());assert(!nearby_db(&db));
  assert(nearby_begin(count,n,crc));send_payload(data,n);assert(nearby_commit());assert(nearby_db(&db)&&db.count==count&&db.generation==1);
  for(uint16_t i=0;i<count;){
    nearby_scan_t rows[32];uint16_t k=count-i>32?32:count-i;
    assert(nearby_scan_block(&db,i,k,true,rows));
    for(uint16_t j=0;j<k;j++){nearby_record_t one;assert(nearby_read(&db,i+j,&one));assert(rows[j].valid&&rows[j].lat==one.lat&&rows[j].lon==one.lon&&rows[j].mode==(one.mode&NEARBY_MODE_MASK)&&rows[j].uhf==(one.rx_hz>=300000000u));}
    i=(uint16_t)(i+k);
  }
  for(uint16_t i=0;i<count;i++){nearby_record_t r;char name[20];assert(nearby_read(&db,i,&r));assert(nearby_text(&db,r.name_offset,name,sizeof name)&&name[0]);}
  assert(nearby_begin(count,n,crc));assert(nearby_chunk(0,data,59));nearby_abort();assert(nearby_db(&db)&&db.generation==1);
  // Simulated torn erase of inactive header: active bank survives, retry succeeds.
  assert(erase_mock(BASE+NEARBY_BANK_BYTES));assert(nearby_begin(count,n,crc));send_payload(data,n);assert(nearby_commit());assert(nearby_db(&db)&&db.generation==2);
  assert(nearby_begin(count,n,crc^1u));send_payload(data,n);assert(!nearby_commit());assert(nearby_db(&db)&&db.generation==2);
  nearby_record_t r={.rx_hz=146940000,.tx_hz=146340000,.mode=NEARBY_FM,.tx_tone=1000,.bw=25};channel_t ch;
  assert(nearby_to_channel(&r,&ch,"TEST")&&ch.tx_tone.value==1000&&ch.rx_hz==r.rx_hz);
  r.tx_tone=NEARBY_UNKNOWN_TONE;assert(!nearby_to_channel(&r,&ch,"TEST"));r.mode=NEARBY_DMR;r.cc=1;r.slot=2;r.tg=93;assert(nearby_to_channel(&r,&ch,"DMR")&&ch.timeslot==2);
  r.mode|=NEARBY_RESTRICTED;assert(!nearby_to_channel(&r,&ch,"DMR"));
  for(unsigned i=0;i<BASE;i++)assert(mem[i]==0x5a);
  for(unsigned i=END;i<sizeof mem;i++)assert(mem[i]==0xa5);
  // Legacy SRN2 header and exact payload survive firmware upgrade, then migrate into other bank.
  memset(mem+BASE,255,2*NEARBY_BANK_BYTES);
  FILE *old=fopen(argv[2],"rb");assert(old);uint8_t oldhdr[16];assert(fread(oldhdr,1,16,old)==16);
  uint32_t oldn,oldcrc;memcpy(&oldn,oldhdr+8,4);memcpy(&oldcrc,oldhdr+12,4);
  uint32_t legacy[7]={0x324e5253,7,oldhdr[6]|oldhdr[7]<<8,oldn,oldcrc,0,0x524e564f};
  legacy[5]=storage_crc32(0,legacy,20);memcpy(mem+BASE,legacy,28);
  assert(fread(mem+BASE+4096,1,oldn,old)==oldn);fclose(old);
  assert(nearby_db(&db)&&db.generation==7&&nearby_read(&db,0,&r));
  nearby_scan_t legacy_scan;assert(nearby_scan_block(&db,0,1,true,&legacy_scan));
  assert(legacy_scan.valid&&legacy_scan.lat==r.lat&&legacy_scan.lon==r.lon&&legacy_scan.mode==(r.mode&NEARBY_MODE_MASK)&&legacy_scan.uhf==(r.rx_hz>=300000000u));
  assert(nearby_begin(count,n,crc));send_payload(data,n);assert(nearby_commit());assert(nearby_db(&db)&&db.generation==8);
  r=(nearby_record_t){.rx_hz=444500000,.tx_hz=449500000,.mode=NEARBY_P25,.tx_tone=0x293,.rx_tone=0x293,.tg=1,.bw=12};
  assert(nearby_to_channel(&r,&ch,"P25")&&ch.mode==RADIO_MODE_P25&&ch.tx_tone.value==0x293);
  r.mode=NEARBY_NXDN;r.tx_tone=r.rx_tone=1;r.slot=2;assert(nearby_to_channel(&r,&ch,"NXDN")&&ch.mode==RADIO_MODE_NXDN);
  r.mode=NEARBY_YSF;r.tx_tone=r.rx_tone=0;assert(nearby_to_channel(&r,&ch,"YSF")&&ch.mode==RADIO_MODE_YSF);
  free(data);printf("PASS: %u entries, both banks, CRC, interrupted upload, protected data, channel conversion\n",count);
}
