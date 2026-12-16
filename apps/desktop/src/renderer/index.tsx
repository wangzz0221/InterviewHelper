/** 渲染器无网络能力；样式随本地构建产物一起加载。 */
import {createRoot} from 'react-dom/client';
import '@shida/answer-view/styles.css';
import './styles.css';
import './workbench.css';
import {App} from './App';

createRoot(document.getElementById('root')!).render(<App/>);
