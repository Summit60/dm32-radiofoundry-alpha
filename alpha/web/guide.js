"use strict";
document.getElementById("copy-plan").onclick=async()=>{try{await navigator.clipboard.writeText(document.getElementById("plan-example").textContent);document.getElementById("copy-status").textContent="Copied."}catch{document.getElementById("copy-status").textContent="Select and copy the example text manually."}};
