// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
#include "nearby_tokens.h"
#include <string.h>
bool nearby_tokens_expand(uint8_t *buffer,uint32_t output_length,uint32_t encoded_length,nearby_token_lookup_t lookup,void *ctx){
 if(!buffer||!lookup||encoded_length>output_length)return false;
 memmove(buffer+output_length-encoded_length,buffer,encoded_length);
 uint32_t read=output_length-encoded_length,write=0;
 while(read<output_length){
  uint8_t ch=buffer[read++];
  if(ch<128){if(write>=output_length)return false;buffer[write++]=ch;continue;}
  uint32_t index,token_length=1;
  if(ch<255)index=ch-128u;
  else {
   uint32_t base=127u;
   for(;;){if(read>=output_length||base>65535u)return false;uint8_t next=buffer[read++];token_length++;if(next!=255 || token_length==4){index=base+next;break;}base+=255u;}
  }
  if(write>read)return false;
  uint32_t n=0;if(!lookup(ctx,index,buffer+write,read-write,&n)||n<token_length||n>read-write)return false;write+=n;
 }
 return write==output_length;
}
