import { Dialog as DialogPrimitive } from "bits-ui";
import Content from "./sheet-content.svelte";
import Description from "../dialog/dialog-description.svelte";
import Footer from "../dialog/dialog-footer.svelte";
import Header from "../dialog/dialog-header.svelte";
import Title from "../dialog/dialog-title.svelte";

const Root = DialogPrimitive.Root;
const Trigger = DialogPrimitive.Trigger;
const Close = DialogPrimitive.Close;

export { Close, Content, Description, Footer, Header, Root, Title, Trigger };
