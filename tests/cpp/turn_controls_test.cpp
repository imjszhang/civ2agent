#include "turn_controls.h"
#include "labor.h"
#include "operation.h"
#include <set>

#include <iostream>

#define CHECK(expr) do { if (!(expr)) { std::cerr << #expr << " failed at " << __LINE__ << '\n'; return 1; } } while (0)

int main() {
  using namespace civ2::detail;
  CHECK(EnabledCommand({{42,"设定所属城市(H)","h",true}}, "home") == 42);
  CHECK(!EnabledCommand({{42,"移动归属至最近城市(H)","h",true}}, "home"));
  CHECK(!EnabledCommand({{42,"部队解散(D)","d",true}}, "disband"));
  CHECK(!EnabledCommand({{42,"部队解散(D)","Shift+D",false}}, "disband"));
  CHECK(EnabledCommand({{43,"部队解散(D)","Shift+D",true}}, "disband") == 43);
  CHECK(!ResourceDiamond(0,0,1,5,true).bit && !ResourceDiamond(3,3,1,5,true).bit);
  CHECK(!ResourceDiamond(1,2,1,5,true).bit && !ResourceDiamond(2,0,21,5,true).bit);
  auto t = ResourceDiamond(2,0,1,5,true);
  CHECK(t.dx==2 && t.dy==0 && t.bit==2 && t.city_id==5 && t.release);
  City city{};
  city.id = 5;
  city.x = 2;
  city.y = 4;
  city.owner = 2;
  city.size = 2;
  city.workers = t.bit;
  const auto visit = CityVisit::Capture(58, city);
  CHECK(visit.Matches(58, city) && visit.SameWorkers(city) && !visit.Matches(59, city));
  for (int i = 0; i < 5; ++i) {
    auto other = city;
    if (i == 0) ++other.id;
    if (i == 1) ++other.x;
    if (i == 2) ++other.y;
    if (i == 3) ++other.owner;
    if (i == 4) ++other.size;
    CHECK(!visit.Matches(58, other));
  }
  city.workers |= 4; // same target bit, different assignment in the same window
  CHECK(!visit.SameWorkers(city));
  city.workers = t.bit;
  city.specialists = 1;
  CHECK(!visit.SameWorkers(city));
  CHECK(!OperationFor("") && !OperationFor("SetWorker") && OperationFor("labor")->handles_dialogs);
  std::set<std::string_view> names;
  for (auto& op : kOperations) {
    CHECK(names.insert(op.name).second && op.path && op.path[0]);
    CHECK(OperationFor(op.name) == &op);
  }
  CHECK(names.size() == 15);
  for (int h : {16,24,32,36,48}) {
    ResourceLayout layout{12,31,12+9*h,31+6*h,h*2,h,h/4,h/2};
    int x=0,y=0;
    std::set<std::pair<int,int>> hit;
    for (int a=-4;a<=4;a++) for (int b=-4;b<=4;b++) {
      auto tile=ResourceDiamond(a,b,0,5,false);
      CHECK(layout.Center(tile,x,y) == bool(tile.bit));
      if (tile.bit) CHECK(hit.emplace(x,y).second);
    }
    CHECK(hit.size()==20 && layout.Center(t,x,y) && x==12+h/4+6*h && y==31+3*h);
    layout.right-=2*h;
    CHECK(!layout.Center(t,x,y));
  }
  civ2::reports::CityManagement row{2,4,2};
  CHECK(!Assignable(row,4,4,true));
  row.worked = std::vector<civ2::reports::WorkedTile>{{2,4},{4,4}};
  row.unworked = std::vector<civ2::reports::UnworkedTile>{{3,5,false},{1,5,true}};
  row.citizens = civ2::reports::Citizens{0,1,0,0,1,0,0};
  CHECK(!Assignable(row,2,4,true) && Assignable(row,4,4,true));
  CHECK(Assignable(row,3,5,false) && !Assignable(row,1,5,false));
  row.citizens->scientists = 1;
  CHECK(!Assignable(row,3,5,false));
  CHECK(WaitAtTurnEnd(0x4000));
  CHECK(WaitAtTurnEnd(0x2a7ce0));
  CHECK(!WaitAtTurnEnd(0));
  CHECK(!WaitAtTurnEnd(0x2a3ce0));
  CHECK(!WaitAtTurnEnd(0xbfff));
  const std::vector<UnitCommand> orders{
    {1,"建立要塞(F)","f",true}, {2,"设防(F)","f",false},
    {3,"空降(P)","p",true}, {4,"清除污染(P)","p",true},
    {5,"加入城市(J)","b",true}, {6,"建筑铁路(R)","r",true},
    {7,"开辟农场(I)","i",true}, {8,"变更为草原","m",true},
    {9,"等待(W)","w",true}, {10,"结束本回合(S)","SPACE",true},
    {11,"结束全部回合(N)","Ctrl+N",true}, {12,"睡眠(S)","s",true}
  };
  CHECK(UniqueCommands(orders));
  for (const auto* order : {"fortify","found_city","road","irrigate","mine","end_turn","","fake"})
    CHECK(!EnabledCommand(orders,order));
  CHECK(EnabledCommand(orders,"clean") == 4);
  CHECK(EnabledCommand(orders,"wait") == 9);
  CHECK(EnabledCommand(orders,"skip") == 10);
  CHECK(EnabledCommand(orders,"sleep") == 12);
  auto changed = orders;
  changed[1].enabled = true;
  CHECK(EnabledCommand(changed,"fortify") == 2);
  changed[4].caption = "建立新城市(B)";
  changed[5].caption = "铺设道路(R)";
  changed[6].caption = "开垦灌溉(I)";
  changed[7].caption = "建立矿场(M)";
  CHECK(EnabledCommand(changed,"found_city") == 5);
  CHECK(EnabledCommand(changed,"road") == 6);
  CHECK(EnabledCommand(changed,"irrigate") == 7);
  CHECK(EnabledCommand(changed,"mine") == 8);
  changed[4].shortcut = "i";
  CHECK(!EnabledCommand(changed,"found_city"));
  changed[5].caption += "abc";
  CHECK(!EnabledCommand(changed,"road"));
  changed.push_back({13,"建立矿场(M)","m",false});
  CHECK(!EnabledCommand(changed,"mine"));
  changed.back() = {2,"建立要塞(F)","f",true};
  CHECK(!EnabledCommand(changed,"fortify"));
  CHECK(!UniqueCommands({}));
}
