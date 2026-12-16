/** 共享渲染与纯文本导出入口。界面宿主另行引入 @shida/answer-view/styles.css。 */
export {AnswerView, type AnswerViewProps} from './AnswerView.js';
export {renderAnswerContent, type AnswerFormat} from './parse.js';
export {extractPlainText} from './plainText.js';
export type {SafeElement, SafeNode} from './sanitize.js';
