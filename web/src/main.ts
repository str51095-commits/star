import { createApp } from 'vue';
import {
  ActionSheet,
  Button,
  Cell,
  CellGroup,
  Checkbox,
  CheckboxGroup,
  Dialog,
  Empty,
  Field,
  DatePicker,
  Form,
  Icon,
  List,
  Loading,
  NavBar,
  NoticeBar,
  Popup,
  PullRefresh,
  Radio,
  RadioGroup,
  Rate,
  Search,
  Switch,
  Tab,
  Tabbar,
  TabbarItem,
  Tabs,
  Tag,
} from 'vant';
import 'vant/lib/index.css';
import './styles.css';
import App from './App.vue';
import { setUnauthorizedHandler } from './api';
import router, { goLogin } from './router';
import { clearMe } from './session';

setUnauthorizedHandler(() => {
  clearMe();
  goLogin();
});

const app = createApp(App);
for (const c of [
  ActionSheet,
  Button,
  Cell,
  CellGroup,
  Checkbox,
  CheckboxGroup,
  Dialog,
  Empty,
  Field,
  DatePicker,
  Form,
  Icon,
  List,
  Loading,
  NavBar,
  NoticeBar,
  Popup,
  PullRefresh,
  Radio,
  RadioGroup,
  Rate,
  Search,
  Switch,
  Tab,
  Tabbar,
  TabbarItem,
  Tabs,
  Tag,
]) {
  app.use(c);
}
app.use(router);
app.mount('#app');
