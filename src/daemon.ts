import path from "node:path";
import {Project} from "./storage.ts";
import {serve} from "./service.ts";
const root=path.resolve(process.argv[2]);
serve(root,new Project(root));
