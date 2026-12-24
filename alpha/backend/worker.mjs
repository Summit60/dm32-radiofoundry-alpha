// SPDX-License-Identifier: MIT
import {EmailMessage} from "cloudflare:email";
import {handle} from "./api.mjs";
export default {
    fetch(request,env,ctx){
        const config=Object.create(env);
        if(env.EMAIL&&env.EMAIL_TO&&env.EMAIL_FROM){
            config.notify=({id,kind})=>{
                const from=env.EMAIL_FROM,to=env.EMAIL_TO;
                if(!/^[^\s@]+@[^\s@]+$/.test(from)||!/^[^\s@]+@[^\s@]+$/.test(to))return;
                const raw="From: "+from+"\r\nTo: "+to+"\r\nSubject: Summit repeater submission\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nA "+kind+" request is waiting in the private review queue. Ticket: "+id+"\r\n";
                return env.EMAIL.send(new EmailMessage(from,to,raw));
            };
        }
        return handle(request,config,ctx);
    }
};
