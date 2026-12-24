// SPDX-License-Identifier: MIT
#include "sim/ui_sim.h"
#include "ui/ui_nav.h"
#include "ui/ui_app.h"
#include "hal_time.h"
#include <stdio.h>
#include <assert.h>
#include <string.h>
extern uint16_t sim_nearby_count;
extern unsigned sim_nearby_block_reads, sim_nearby_record_reads, sim_nearby_text_reads;
extern unsigned sim_nearby_block_ms;
extern bool sim_nearby_unique_names;
static void run(const char *s){char err[200];if(!sim_run(s,err,sizeof err)){fprintf(stderr,"%s: %s\n",s,err);assert(0);}}
int main(int argc,char **argv){
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY_OPTIONS,1);
  run("expect:screen=nearby-options down down down ok wait:1000 expect:screen=nearby");
  ui_push(SCR_NEARBY_OPTIONS,0);
  run("expect:screen=nearby-options back expect:screen=nearby");

  run("wait:2000");
  unsigned records_before=sim_nearby_record_reads,text_before=sim_nearby_text_reads;
  run("down up down up");
  assert(sim_nearby_record_reads==records_before && sim_nearby_text_reads==text_before);
  sim_save_png("/tmp/nearby-list.png",1);
  run("ok expect:screen=nearby-detail");
  sim_save_png("/tmp/nearby-detail.png",1);
  run("down down down down down ok expect:screen=home");
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY,0);run("wait:1000 ok down down down down down down ok expect:screen=nearby-zone");
  sim_save_png("/tmp/nearby-zone.png",1);
  run("ok");assert(sim_rec.codeplug_writes==1);
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY,0);run("wait:1000 down ok expect:screen=nearby-detail");
  sim_save_png("/tmp/nearby-dmr.png",1);
  run("down down down down ok expect:screen=nearby-groups");
  sim_save_png("/tmp/nearby-groups.png",1);
  run("down ok expect:screen=nearby-detail");
  sim_save_png("/tmp/nearby-dmr-configured.png",1);
  run("down ok expect:screen=home");
  assert(sim_rec.tx_id==93);
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY_OPTIONS,0);run("ok ok ok");sim_save_png("/tmp/nearby-mode-filter.png",1);run("ok ok ok");
  // New digital modes have their own fields. Use directly selected results after GPS search.
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY,0);run("wait:1000 down down ok expect:screen=nearby-detail");
  sim_save_png("/tmp/nearby-p25.png",1);
  run("down down down down down ok expect:screen=home");
  assert(sim_rec.tx_id==1);
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY,0);run("wait:1000 down down down ok expect:screen=nearby-detail");
  sim_save_png("/tmp/nearby-nxdn.png",1);
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY,0);run("wait:1000 down down down down ok expect:screen=nearby-detail");
  sim_save_png("/tmp/nearby-ysf.png",1);
  // Names should appear together, not one row at a time.
  sim_nearby_count = 6;
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY,0);
  ui_nearby_tick(hal_millis());
  assert(ui_scr[SCR_NEARBY]->count()==0);
  for (int i=0;i<5;i++) { ui_nearby_tick(hal_millis()); assert(ui_scr[SCR_NEARBY]->count()==0); }
  ui_nearby_tick(hal_millis());
  assert(ui_scr[SCR_NEARBY]->count()==7);
  sim_nearby_count = 150;
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  sim_nearby_block_reads = 0;
  ui_push(SCR_NEARBY,0);
  run("wait:5000");
  unsigned reads = sim_nearby_block_reads;
  unsigned label_reads = sim_nearby_record_reads;
  assert(reads > 0);
  assert(ui_scr[SCR_NEARBY]->count()==12); // ten results, next page and options
  for (int page = 0; page < 3; page++) {
    for (int row = 0; row < 10; row++) run("down");
    run("ok expect:screen=nearby");
    assert(sim_nearby_block_reads == reads);
    assert(sim_nearby_record_reads == label_reads);
    assert(ui_scr[SCR_NEARBY]->count()==13); // ten results, next, previous and options
  }
  // The fifth page starts the next cache group; going back reuses the saved group boundary.
  for (int row = 0; row < 10; row++) run("down");
  run("ok wait:5000 expect:screen=nearby");
  assert(sim_nearby_block_reads > reads);
  reads = sim_nearby_block_reads;
  for (int row = 0; row < 11; row++) run("down");
  run("ok wait:5000 expect:screen=nearby");
  assert(sim_nearby_block_reads > reads);
  reads = sim_nearby_block_reads;
  ui_push(SCR_NEARBY_OPTIONS,0);
  run("back expect:screen=nearby");
  assert(sim_nearby_block_reads == reads);
  // Every entry appears once as we cross several four-page boundaries, including equal distances.
  bool seen[150] = {0};
  sim_nearby_unique_names = true;
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  ui_push(SCR_NEARBY,0);
  run("wait:5000");
  for (int page = 0; page < 15; page++) {
    for (int row = 0; row < 10; row++) {
      unsigned index;
      assert(sscanf(ui_app_focus_label(),"R%u",&index)==1 && index<150 && !seen[index]);
      seen[index]=true;
      if (row < 9 || page < 14) run("down");
    }
    if (page < 14) run("ok wait:5000 expect:screen=nearby");
  }
  for (int i=0;i<150;i++) assert(seen[i]);
  sim_nearby_unique_names = false;
  // A large search uses fast batches when reads are quick, and yields when flash reads take longer.
  sim_nearby_count = 6000;
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  sim_nearby_block_ms = 0;
  ui_push(SCR_NEARBY,0);
  assert(ui_app_work_pending());
  reads = sim_nearby_block_reads;
  ui_nearby_tick(hal_millis());
  assert(sim_nearby_block_reads - reads == 4);
  sim_reset(sim_geom_find("240x320i10x5"),SIM_MAP_K);
  sim_nearby_block_ms = 0;
  ui_push(SCR_NEARBY,0);
  sim_nearby_block_ms = 8;
  reads = sim_nearby_block_reads;
  ui_nearby_tick(hal_millis());
  assert(sim_nearby_block_reads - reads <= 2);
  assert(ui_app_work_pending());
  run("back expect:screen=home");
  assert(!ui_app_work_pending());
  sim_nearby_block_ms = 0;
  puts("PASS Nearby list, Make active, Save to channel, mapped DMR selection and mode options");
}
